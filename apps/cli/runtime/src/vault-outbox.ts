import { SyncBatchRejected, syncWriteMembers, VaultError } from '@visomi-stack/shared-db';
import type { PendingWrite, SyncReplica } from '@visomi-stack/web-frontend-db';

import { VaultHttpError } from './vault-http';
import type { FileVaultStorage } from './vault-storage';

type Outbox = { storage: FileVaultStorage; replica: SyncReplica; id: string; signal: AbortSignal };
export type AcknowledgeDiscard = (signal: AbortSignal) => Promise<void>;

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
  try {
    await outbox.replica.flush(true);
  } catch (error) {
    if (!(error instanceof SyncBatchRejected)) {
      throw error;
    }

    // A previous push may have committed. Check authenticated history before giving up the outbox.
    await outbox.replica.pull(true);

    const accepted = await acknowledgePending(outbox, operationId);

    if (!accepted) {
      await discardBatch(outbox, operationId);
    }
  }
}

async function discardBatch({ replica, signal }: Outbox, operationId: string): Promise<never> {
  signal.throwIfAborted();

  await replica.resolve(operationId, null);

  throw new Error('sync_batch_discarded');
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
    await discardBatch(outbox, operationId);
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
  if (failure !== undefined && (!(failure instanceof Error) || failure.message !== 'sync_batch_discarded')) {
    return;
  }

  const operationId = storage.discardedBatch;

  if (!operationId) {
    return;
  }

  if (acknowledge) {
    await acknowledge(signal);

    await storage.acknowledgeDiscardedBatch(operationId);
  }

  throw new Error('sync_batch_discarded');
}
