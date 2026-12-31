import { documentSchema, type Database } from '@visomi-stack/backend-db';
import { privateObjectSignatureSeconds, type PrivateObjects } from '@visomi-stack/backend-shared';
import { and, asc, eq, gt, lte, sql } from 'drizzle-orm';

const { documents, assistantJobDocuments, documentLimits } = documentSchema;
const { partBytes, pageSize } = documentLimits;
const now = sql`clock_timestamp()`;
const settleSeconds = 60;
const settleAt = sql`clock_timestamp() + ${settleSeconds} * interval '1 second'`;
const writeGraceSeconds = privateObjectSignatureSeconds + settleSeconds;

type StoredDocument = typeof documents.$inferSelect;
type Location = Pick<StoredDocument, 'id' | 'userId' | 'ciphertextBytes'>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export type JobDocument = {
  ciphertextBytes: number;
  open: (signal?: AbortSignal) => AsyncIterable<Buffer>;
};

export function documentStorageEnabled(environment: NodeJS.ProcessEnv) {
  return environment['DOCUMENT_STORAGE'] === 'on';
}

export function documentPartKey({ id, userId }: Location, part: number) {
  return `${documentSchema.documentPrefix}${userId}/${id}/${part}`;
}

export function documentPartSize(ciphertextBytes: number, part: number) {
  return Math.min(partBytes, ciphertextBytes - (part - 1) * partBytes);
}

export async function* readDocumentParts(objects: PrivateObjects, document: Location, signal?: AbortSignal) {
  const { ciphertextBytes } = document;

  for (let part = 1; part <= Math.ceil(ciphertextBytes / partBytes); part++) {
    signal?.throwIfAborted();

    const bytes = await objects
      .get(documentPartKey(document, part), documentPartSize(ciphertextBytes, part), signal)
      .catch(() => {
        throw new Error('document_storage_unavailable');
      });

    yield bytes;
  }
}

export async function* documentsForJob(
  db: Database,
  objects: PrivateObjects,
  jobId: string,
): AsyncGenerator<JobDocument> {
  const belongsToJob = and(eq(assistantJobDocuments.jobId, jobId), eq(documents.state, 'ready'));
  const forJob = () =>
    db
      .select({ id: documents.id, userId: documents.userId, ciphertextBytes: documents.ciphertextBytes })
      .from(assistantJobDocuments)
      .innerJoin(
        documents,
        and(eq(documents.id, assistantJobDocuments.documentId), eq(documents.userId, assistantJobDocuments.userId)),
      );
  let after: string | undefined;

  do {
    const page = await forJob()
      .where(and(belongsToJob, after ? gt(documents.id, after) : undefined))
      .orderBy(asc(documents.id))
      .limit(pageSize);

    for (const { id, ciphertextBytes } of page) {
      yield {
        ciphertextBytes,
        async *open(signal) {
          const [document] = await forJob().where(and(belongsToJob, eq(documents.id, id)));

          if (!document) {
            throw new Error('document_unavailable');
          }

          yield* readDocumentParts(objects, document, signal);
        },
      };
    }

    after = page.length === pageSize ? page.at(-1)?.id : undefined;
  } while (after);
}

export async function markDocumentForDeletion(tx: Transaction, document: StoredDocument) {
  await tx
    .update(documents)
    .set({
      state: 'deleting',
      // Completion can race another admitted PUT. Keep its signature expiry and the bucket's settle window.
      cleanupAt: sql`greatest(
        ${document.state === 'pending' ? settleAt : now},
        ${documents.lastPartWriteAt} + ${writeGraceSeconds} * interval '1 second'
      )`,
    })
    .where(eq(documents.id, document.id));

  await tx.delete(assistantJobDocuments).where(eq(assistantJobDocuments.documentId, document.id));
}

export async function cleanDocumentStorage(db: Database, objects: PrivateObjects, id?: string) {
  if (!id) {
    await db.transaction(async (tx) => {
      const [expired] = await tx
        .select()
        .from(documents)
        .where(and(eq(documents.state, 'pending'), lte(documents.cleanupAt, now)))
        .orderBy(asc(documents.cleanupAt))
        .limit(1)
        .for('update', { skipLocked: true });

      if (expired) {
        await markDocumentForDeletion(tx, expired);
      }
    });
  }

  return db.transaction(async (tx) => {
    const [document] = await tx
      .select()
      .from(documents)
      .where(and(eq(documents.state, 'deleting'), lte(documents.cleanupAt, now), id ? eq(documents.id, id) : undefined))
      .orderBy(asc(documents.cleanupAt))
      .limit(1)
      .for('update', { skipLocked: true });

    if (!document) {
      return 'none';
    }

    const count = Math.ceil(document.ciphertextBytes / partBytes);
    const results = await Promise.allSettled(
      Array.from({ length: count }, (_, index) => objects.delete(documentPartKey(document, index + 1))),
    );

    if (results.some(({ status }) => status === 'rejected')) {
      await tx.update(documents).set({ cleanupAt: settleAt }).where(eq(documents.id, document.id));

      return 'retry';
    }

    await tx.delete(documents).where(eq(documents.id, document.id));

    return 'deleted';
  });
}
