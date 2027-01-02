import { parseLedger } from '@nive/finance';
import { VaultError, type DataEnvelope, type WrappingContext } from '@visomi-stack/shared-db';
import {
  webCryptoDigest,
  type DeviceCustody,
  type PendingWrite,
  type SyncReplica,
} from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';
import { z } from 'zod';

import { keptChangeDraftKey, personalVaultDraftKey } from './kept-change-storage';
import { personalLedgerObjectId } from './vault-contracts';

export { personalVaultDraftKey } from './kept-change-storage';

const draftSchema = z.strictObject({
  id: z.uuid(),
  scope: z.string(),
  baseRevision: z.number().int().nonnegative(),
  text: z.string(),
});

const partSchema = draftSchema.extend({ position: z.number().int().nonnegative(), count: z.number().int().positive() });
const maxPartCharacters = 128 * 1024;

type Draft = Omit<z.infer<typeof draftSchema>, 'scope'> & { envelope: DataEnvelope | DataEnvelope[] };

export async function deviceDraftDigest(draft: Draft['envelope'] | undefined): Promise<string | undefined> {
  return draft && webCryptoDigest(crypto)(JSON.stringify(draft));
}

export class PersonalVaultDraft {
  private readonly objectId: string;

  readonly key: string;

  constructor(
    private readonly storage: Pick<IndexedDbReplicaStorage, 'localDraft' | 'saveLocalDraft' | 'enqueue'>,
    private readonly device: Pick<DeviceCustody, 'encryptLocalDraft' | 'decryptLocalDraft'>,
    private readonly replicaId: string,
    binding: WrappingContext,
    private readonly lifetime: {
      crypto: Crypto;
      current: () => void;
      usage?: ReturnType<IndexedDbReplicaStorage['encryptionUsage']>;
      reviewObjectId?: string;
    },
  ) {
    const reviewId = lifetime.reviewObjectId;

    this.objectId = reviewId ?? personalLedgerObjectId;
    this.key = reviewId
      ? keptChangeDraftKey(replicaId, binding.deviceId, reviewId)
      : personalVaultDraftKey(replicaId, binding.deviceId);
  }

  async read(): Promise<Draft | undefined> {
    const envelope = await this.storage.localDraft(this.key);

    this.lifetime.current();

    if (!envelope) {
      return;
    }

    if (!Array.isArray(envelope)) {
      const { scope: _scope, ...draft } = await this.openPart(envelope, draftSchema);

      return { ...draft, envelope };
    }

    const parts = [];

    for (const [position, part] of envelope.entries()) {
      const decoded = await this.openPart(part, partSchema);
      const first = parts[0];

      const mismatched = first && (first.id !== decoded.id || first.baseRevision !== decoded.baseRevision);

      if (decoded.position !== position || decoded.count !== envelope.length || mismatched) {
        throw new VaultError('corrupt');
      }

      parts.push(decoded);
    }

    const { id, baseRevision } = parts[0];

    return { id, baseRevision, text: parts.map(({ text }) => text).join(''), envelope };
  }

  async save(
    text: string,
    revision: number,
    previous?: Draft,
    authorize = this.lifetime.current,
    options?: (() => void) | { operationId: string },
  ): Promise<Draft> {
    const draft = await this.prepare(text, previous?.baseRevision ?? revision, authorize);

    await this.storage.saveLocalDraft(
      this.key,
      previous?.envelope,
      draft.envelope,
      () => {
        authorize();

        if (typeof options === 'function') {
          options();
        }
      },
      typeof options === 'object' ? { replicaId: this.replicaId, operationId: options.operationId } : this.replicaId,
    );

    return draft;
  }

  async prepare(text: string, baseRevision: number, authorize = this.lifetime.current): Promise<Draft> {
    const draft = { id: this.lifetime.crypto.randomUUID(), baseRevision, text };
    const count = Math.ceil(text.length / maxPartCharacters);
    let envelope: Draft['envelope'];

    if (count <= 1) {
      const part = await this.sealPart({ ...draft, scope: this.key });

      envelope = part;
    } else {
      const parts = [];

      for (let position = 0; position < count; position++) {
        authorize();
        const start = position * maxPartCharacters;
        const part = await this.sealPart({
          ...draft,
          scope: this.key,
          position,
          count,
          text: text.slice(start, start + maxPartCharacters),
        });

        parts.push(part);
      }

      envelope = parts;
    }

    return { ...draft, envelope };
  }

  async promote(
    draft: Draft,
    replica: Pick<SyncReplica, 'requireWriter'>,
    prepare: (draft: Draft) => Promise<PendingWrite>,
    retain?: (id: string) => Promise<{ key: string; envelope: Draft['envelope'] }>,
  ): Promise<string> {
    await replica.requireWriter();

    const text = JSON.stringify(parseLedger(JSON.parse(draft.text)));
    const write = await prepare({ ...draft, text });
    const keptDraft = await retain?.(write.operationId);
    const pin = await replica.requireWriter();

    await this.storage.enqueue(this.replicaId, write, pin, {
      current: this.lifetime.current,
      localDraft: { key: this.key, envelope: draft.envelope },
      ...(keptDraft && { keptDraft }),
    });

    return write.operationId;
  }

  async discard(draft: Draft): Promise<void> {
    await this.storage.saveLocalDraft(this.key, draft.envelope, undefined, this.lifetime.current, this.replicaId);
  }

  private async openPart<T>(envelope: DataEnvelope, schema: z.ZodType<T & { scope: string }>) {
    const bytes = await this.device.decryptLocalDraft(this.objectId, envelope);

    try {
      this.lifetime.current();
      const draft = schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));

      if (draft.scope !== this.key) {
        throw new VaultError('corrupt');
      }

      return draft;
    } catch (error) {
      if (error instanceof VaultError) {
        throw error;
      }

      throw new VaultError('corrupt');
    } finally {
      bytes.fill(0);
    }
  }

  private async sealPart(part: z.infer<typeof draftSchema> | z.infer<typeof partSchema>) {
    const bytes = new TextEncoder().encode(JSON.stringify(part));

    try {
      const envelope = await this.device.encryptLocalDraft(this.objectId, bytes, this.lifetime.usage);

      return envelope;
    } finally {
      bytes.fill(0);
    }
  }
}
