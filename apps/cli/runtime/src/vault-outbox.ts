import { SyncBatchRejected, syncWriteMembers, VaultError } from '@visomi-stack/shared-db';
import type { PendingWrite, ReplicaPin, SyncReplica } from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

import { VaultHttpError } from './vault-http';
import type { FileVaultStorage } from './vault-storage';

const batchNotice = z.strictObject({
  operationId: z.uuid(),
  code: z.enum(['sync_batch_discarded', 'sync_batch_unknown']),
});

export type BatchNotice = z.infer<typeof batchNotice>;
export type BatchNoticeCode = BatchNotice['code'];
export const persistedBatchNotice = z.union([
  batchNotice,
  // Older notices kept only the operation ID, without evidence of the outcome.
  z.uuid().transform((operationId): BatchNotice => ({ operationId, code: 'sync_batch_unknown' })),
]);

type Outbox = { storage: FileVaultStorage; replica: SyncReplica; id: string; signal: AbortSignal };
export type AcknowledgeDiscard = (code: BatchNoticeCode, signal: AbortSignal) => Promise<void>;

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
      const pin = await storage.pin(id);

      await resolveBatch(outbox, pending, pin);
    }
  }
}

async function resolveBatch(
  { storage, replica, signal }: Outbox,
  pending: PendingWrite,
  pin: ReplicaPin,
): Promise<never> {
  signal.throwIfAborted();

  // While the original head and authority still hold, an earlier attempt can still publish.
  if (
    pin.cursor === pending.head.cursor &&
    pin.epoch === pending.authorization.epoch &&
    pin.generation === syncWriteMembers(pending)[0].envelope.context.key.generation
  ) {
    throw new Error('sync_batch_unknown');
  }

  await replica.resolve(pending.operationId, null);

  throw new Error(storage.batchNotice?.code ?? 'sync_batch_unknown');
}

export async function reconcilePendingWrite(outbox: Outbox, pending: PendingWrite) {
  const { storage, replica, id } = outbox;
  const { operationId } = pending;
  const accepted = await acknowledgePending(outbox, operationId);

  if (accepted) {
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
    await resolveBatch(outbox, pending, pin);
  }

  // The stream moved or the receipt expired. A new ledger write needs a fresh review.
  await replica.resolve(operationId, null);
}

export async function reportDiscard(
  storage: FileVaultStorage,
  signal: AbortSignal,
  acknowledge?: AcknowledgeDiscard,
  failure?: unknown,
) {
  const notice = storage.batchNotice;
  const failureCode = failure instanceof Error ? failure.message : undefined;

  if (!notice || (failure !== undefined && failureCode !== notice.code)) {
    return;
  }

  if (acknowledge) {
    await acknowledge(notice.code, signal);

    await storage.acknowledgeDiscardedBatch(notice.operationId);
  }

  throw new Error(notice.code);
}
