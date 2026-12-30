import {
  cleanDocumentStorage,
  documentPartKey,
  documentPartSize,
  markDocumentForDeletion,
  readDocumentParts,
} from '@nive/backend-assistant/documents';
import { documentSchema, type Database } from '@visomi-stack/backend-db';
import type { PrivateObjects } from '@visomi-stack/backend-shared';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, gt, gte, or, sql, sum } from 'drizzle-orm';

import { lockIdentity, type Principal, type Transaction } from '../auth/shared/identity';

const { documents, documentLimits } = documentSchema;
const { accountBytes, fileBytes, pageSize, partBytes } = documentLimits;
const expiry = sql`clock_timestamp() + interval '1 hour'`;
const live = sql`${documents.cleanupAt} > clock_timestamp()`;

type Actor = { sessionId: string; principal: Principal };
const metadata = { id: documents.id, ciphertextBytes: documents.ciphertextBytes, createdAt: documents.createdAt };
const pending = and(eq(documents.state, 'pending'), live);
const ready = eq(documents.state, 'ready');
const ownedBy = (userId: string, id: string) => and(eq(documents.userId, userId), eq(documents.id, id));

export class DocumentService {
  constructor(
    private readonly db: Database,
    private readonly objects: PrivateObjects,
  ) {}

  async start(actor: Actor, ciphertextBytes: number) {
    if (ciphertextBytes > fileBytes) {
      throw new HttpError(413, 'document_size_invalid');
    }

    return this.withAccount(actor, async (tx, userId) => {
      // lockIdentity locks the owner before this sum, so concurrent starts observe earlier reservations.
      const [used] = await tx
        .select({ bytes: sum(documents.ciphertextBytes) })
        .from(documents)
        .where(eq(documents.userId, userId));

      if (Number(used.bytes) + ciphertextBytes > accountBytes) {
        throw new HttpError(409, 'document_quota_exceeded');
      }

      const [document] = await tx
        .insert(documents)
        .values({ userId, ciphertextBytes, cleanupAt: expiry })
        .returning({ id: documents.id, expiresAt: documents.cleanupAt });

      return { ...document, partBytes };
    });
  }

  async uploadPart(actor: Actor, id: string, part: number, bytes: Buffer<ArrayBuffer>) {
    const offset = (part - 1) * partBytes;
    const { objectKey, issuedAt } = await this.withAccount(actor, async (tx, userId) => {
      const match = and(ownedBy(userId, id), pending);
      const [document] = await tx.select().from(documents).where(match).for('update');

      if (!document) {
        throw new HttpError(404, 'not_found');
      }

      if (offset > document.receivedBytes || offset >= document.ciphertextBytes) {
        throw new HttpError(409, 'document_part_order');
      }

      if (bytes.length !== documentPartSize(document.ciphertextBytes, part)) {
        throw new HttpError(400, 'document_part_size');
      }

      const partKey = documentPartKey(document, part);

      if (offset < document.receivedBytes) {
        return { objectKey: partKey, issuedAt: null };
      }

      // Commit the signing time before releasing the row lock. Cleanup can then wait out this PUT.
      const [grant] = await tx
        .update(documents)
        .set({ lastPartWriteAt: sql`greatest(${documents.lastPartWriteAt}, clock_timestamp())` })
        .where(eq(documents.id, id))
        .returning({ issuedAt: documents.lastPartWriteAt });

      return { objectKey: partKey, issuedAt: grant.issuedAt };
    });

    await this.storePart(objectKey, bytes, issuedAt);

    await this.recordPart(actor, id, offset, bytes.length);
  }

  async complete(actor: Actor, id: string) {
    return this.withAccount(actor, async (tx, userId) => {
      const [document] = await tx
        .select({ ...metadata, receivedBytes: documents.receivedBytes })
        .from(documents)
        .where(and(ownedBy(userId, id), or(ready, pending)))
        .for('update');

      if (!document) {
        throw new HttpError(404, 'not_found');
      }

      if (document.receivedBytes !== document.ciphertextBytes) {
        throw new HttpError(409, 'document_upload_incomplete');
      }

      await tx.update(documents).set({ state: 'ready', cleanupAt: null }).where(eq(documents.id, id));

      return { id, ciphertextBytes: document.ciphertextBytes, createdAt: document.createdAt };
    });
  }

  async list(actor: Actor, after?: string) {
    return this.withAccount(actor, async (tx, userId) => {
      const page = await tx
        .select(metadata)
        .from(documents)
        .where(and(eq(documents.userId, userId), ready, after ? gt(documents.id, after) : undefined))
        .orderBy(asc(documents.id))
        .limit(pageSize + 1);
      const items = page.slice(0, pageSize);

      return { items, next: page.length > pageSize ? items[pageSize - 1].id : null };
    });
  }

  async download(actor: Actor, id: string) {
    const document = await this.withAccount(actor, async (tx, userId) => {
      const [row] = await tx
        .select({ ...metadata, userId: documents.userId })
        .from(documents)
        .where(and(ownedBy(userId, id), ready));

      if (!row) {
        throw new HttpError(404, 'not_found');
      }

      return row;
    });

    return {
      ciphertextBytes: document.ciphertextBytes,
      open: (signal: AbortSignal) => readDocumentParts(this.objects, document, signal),
    };
  }

  async delete(actor: Actor, id: string) {
    await this.withAccount(actor, async (tx, userId) => {
      const [document] = await tx.select().from(documents).where(ownedBy(userId, id)).for('update');

      if (!document) {
        throw new HttpError(404, 'not_found');
      }

      if (document.state !== 'deleting') {
        await markDocumentForDeletion(tx, document);
      }
    });

    const result = await cleanDocumentStorage(this.db, this.objects, id);

    return result === 'deleted';
  }

  private async storePart(key: string, bytes: Buffer<ArrayBuffer>, issuedAt: Date | null) {
    if (issuedAt) {
      const written = await this.objects.put(key, bytes, issuedAt);

      if (written) {
        return;
      }
    }

    const existing = await this.objects.get(key, bytes.length);

    if (!bytes.equals(existing)) {
      throw new HttpError(409, 'document_part_conflict');
    }
  }

  private async recordPart(actor: Actor, id: string, offset: number, length: number) {
    await this.withAccount(actor, async (tx, userId) => {
      const end = offset + length;
      const match = and(ownedBy(userId, id), pending);
      const [updated] = await tx
        .update(documents)
        .set({ receivedBytes: end })
        .where(and(match, eq(documents.receivedBytes, offset)))
        .returning({ id: documents.id });

      if (updated) {
        return;
      }

      // The immutable bytes were checked against storage, so another successful writer can satisfy this retry.
      const [current] = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(and(match, gte(documents.receivedBytes, end)));

      if (!current) {
        throw new HttpError(404, 'not_found');
      }
    });
  }

  private withAccount<T>(actor: Actor, work: (tx: Transaction, userId: string) => Promise<T>) {
    return this.db.transaction(
      async (tx) => {
        const { sessionId, principal } = actor;
        const user = await lockIdentity(tx, sessionId, principal);

        if (!user.emailVerifiedAt) {
          throw new HttpError(403, 'account_verification_required');
        }

        return work(tx, user.id);
      },
      { isolationLevel: 'read committed' },
    );
  }
}
