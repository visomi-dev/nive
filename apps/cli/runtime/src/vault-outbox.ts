import {
  deviceActionSchema,
  maxSyncBatchWrites,
  SyncBatchRejected,
  syncPendingWriteSchema,
  syncWriteMembers,
  syncWriteSchema,
  VaultError,
} from '@visomi-stack/shared-db';
import {
  batchProvenUnpublished,
  outboxVersion,
  type PendingWrite,
  type SyncReplica,
} from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

import { VaultHttpError } from './vault-http';
import type { FileVaultStorage } from './vault-storage';

export const batchNotice = z.strictObject({
  operationId: z.uuid(),
  code: z.enum(['sync_batch_discarded', 'sync_batch_unknown', 'sync_batch_pending']),
});

export type BatchNotice = z.infer<typeof batchNotice>;
export type BatchNoticeCode = BatchNotice['code'];
export const persistedBatchNotice = z.union([
  batchNotice,
  // Older notices kept only the operation ID, without evidence of the outcome.
  z.uuid().transform((operationId): BatchNotice => ({ operationId, code: 'sync_batch_unknown' })),
]);

const singleOutbox = z.strictObject({
  write: syncWriteSchema,
  seen: z.boolean(),
  needsRebase: z.literal(true).optional(),
});
const runtimeOutbox = singleOutbox.extend({
  version: z.literal(outboxVersion),
  write: syncPendingWriteSchema,
  observed: z.number().int().min(0).max(maxSyncBatchWrites).optional(),
  outcomeUnknown: z.literal(true).optional(),
});
const legacyOutbox = singleOutbox
  .extend({
    write: syncWriteSchema.extend({ authorization: deviceActionSchema.omit({ target: true }) }),
  })
  .transform(({ write, seen }): z.output<typeof runtimeOutbox> => ({
    version: outboxVersion,
    write: { ...write, authorization: { ...write.authorization, target: write.envelope.context.target } },
    seen,
    needsRebase: true as const,
  }));

export const persistedRuntimeOutbox = z.union([
  runtimeOutbox,
  singleOutbox.transform((entry): z.output<typeof runtimeOutbox> => ({ ...entry, version: outboxVersion })),
  legacyOutbox,
]);

export function clearPendingBatchNotice(state: { discardedBatch?: BatchNotice }, operationId: string) {
  if (state.discardedBatch?.operationId === operationId && state.discardedBatch.code === 'sync_batch_pending') {
    delete state.discardedBatch;
  }
}

export function recordRejectedBatch(
  state: { outbox?: z.infer<typeof runtimeOutbox>; discardedBatch?: BatchNotice; pin: { cursor: number } },
  operationId: string,
) {
  const entry = state.outbox;

  if (entry?.write.protocol !== 2 || entry.write.operationId !== operationId || entry.seen) {
    throw new VaultError('revision-conflict');
  }

  if (batchProvenUnpublished(entry.write, entry, state.pin.cursor)) {
    state.discardedBatch = { operationId, code: 'sync_batch_discarded' };
    delete state.outbox;
  } else if (!entry.outcomeUnknown) {
    entry.outcomeUnknown = true;
    state.discardedBatch = { operationId, code: 'sync_batch_pending' };
  }
}

export async function requireNoPendingBatch(storage: FileVaultStorage, id: string) {
  const pending = await storage.pending(id);

  if (pending?.protocol === 2) {
    throw new Error('sync_batch_pending');
  }
}

type Outbox = { storage: FileVaultStorage; replica: SyncReplica; id: string; signal: AbortSignal };

async function acknowledgePending({ storage, id }: Outbox, operationId: string): Promise<boolean> {
  try {
    await storage.acknowledged(id, operationId);

    return true;
  } catch (error) {
    if (!(error instanceof VaultError) || error.code !== 'revision-conflict') {
      throw error;
    }

    return false;
  }
}

export async function flushPendingWrite(outbox: Outbox, operationId: string) {
  const { storage, replica, id } = outbox;

  try {
    await replica.flush(true);
  } catch (error) {
    const pending = await storage.pending(id);
    const needsRebase = await storage.requiresRebase(id, operationId);

    if (
      pending?.protocol !== 2 ||
      pending.operationId !== operationId ||
      (!(error instanceof SyncBatchRejected) && !needsRebase)
    ) {
      throw error;
    }

    // A previous push may have committed. Check authenticated history before giving up the outbox.
    await replica.pull(true);

    const accepted = await acknowledgePending(outbox, operationId);

    if (!accepted) {
      return settleBatch(outbox, operationId);
    }
  }
}

async function settleBatch({ storage, id, signal }: Outbox, operationId: string): Promise<BatchNoticeCode> {
  signal.throwIfAborted();

  await storage.settleRejectedBatch(id, operationId);

  return storage.batchOutcomeUnknown(id, operationId) ? 'sync_batch_pending' : 'sync_batch_discarded';
}

export async function reconcilePendingWrite(outbox: Outbox, pending: PendingWrite) {
  const { storage, replica, id } = outbox;
  const { operationId } = pending;
  const accepted = await acknowledgePending(outbox, operationId);

  if (accepted || storage.batchOutcomeUnknown(id, operationId)) {
    return;
  }

  const [pin, needsRebase] = await Promise.all([storage.pin(id), storage.requiresRebase(id, operationId)]);

  if (needsRebase && pending.protocol === 1) {
    throw new Error('sync_conflict');
  }

  if (
    !needsRebase &&
    pin.cursor === pending.head.cursor &&
    pin.checkpoint === pending.head.checkpoint &&
    pin.epoch === pending.authorization.epoch &&
    pin.generation === syncWriteMembers(pending)[0].envelope.context.key.generation
  ) {
    try {
      await flushPendingWrite(outbox, operationId);

      return;
    } catch (error) {
      if (pending.protocol !== 1 || !(error instanceof VaultHttpError) || error.code !== 'operation_expired') {
        throw error;
      }
    }
  }

  if (pending.protocol === 2) {
    await settleBatch(outbox, operationId);

    return;
  }

  // The stream moved or the receipt expired. A new ledger write needs a fresh review.
  await replica.resolve(operationId, null);
}
