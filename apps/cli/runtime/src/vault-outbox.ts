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
  type ReplicaPin,
  type SyncReplica,
} from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

import { RetryablePushError, VaultHttpError } from './vault-http';
import type { FileVaultStorage } from './vault-storage';

const batchNotice = z.strictObject({
  operationId: z.uuid(),
  code: z.enum(['sync_batch_discarded', 'sync_batch_unknown', 'sync_batch_pending', 'sync_push_deferred']),
  id: z.uuid(),
});

export const maxBatchNotices = 16;

export const batchNotices = z.array(batchNotice).max(maxBatchNotices);

export type BatchNotice = z.infer<typeof batchNotice>;
export type BatchNoticeCode = BatchNotice['code'];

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
  pushDeferred: z.literal(true).optional(),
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

function reserveBatchNoticeSlots(notices: BatchNotice[], slots: number) {
  if (notices.length > maxBatchNotices - slots) {
    throw new Error('sync_notices_full');
  }
}

export function addBatchNotice(notices: BatchNotice[], operationId: string, code: BatchNoticeCode) {
  if (notices.some((notice) => notice.operationId === operationId && notice.code === code)) {
    return;
  }

  reserveBatchNoticeSlots(notices, 1);
  notices.push({ id: crypto.randomUUID(), operationId, code });
}

type OutboxState = { outbox?: z.infer<typeof runtimeOutbox>; notices: BatchNotice[] };

function isProgressNotice({ code }: BatchNotice) {
  return code === 'sync_batch_pending' || code === 'sync_push_deferred';
}

export function retireProgressNotices(notices: BatchNotice[]) {
  return notices.filter((notice) => !isProgressNotice(notice));
}

export function reserveWriteNotices(notices: BatchNotice[]) {
  const retained = retireProgressNotices(notices);

  // Reserve room for a deferral, an uncertain outcome and a later discard.
  reserveBatchNoticeSlots(retained, 3);

  return retained;
}

export function activeNotices({ notices, outbox }: OutboxState) {
  return notices.filter((notice) => {
    const pending = notice.operationId === outbox?.write.operationId;

    // The sidecar can lead the snapshot if the process stops between renames.
    return isProgressNotice(notice) ? pending : notice.code === 'sync_batch_unknown' || !pending;
  });
}

export function deferPendingPush(state: OutboxState, operationId: string) {
  const entry = state.outbox;

  if (entry?.write.operationId !== operationId || entry.pushDeferred) {
    return;
  }

  entry.pushDeferred = true;
  addBatchNotice(state.notices, operationId, 'sync_push_deferred');
}

export function recordRejectedBatch(state: OutboxState & { pin: { cursor: number } }, operationId: string) {
  const entry = state.outbox;

  if (entry?.write.protocol !== 2 || entry.write.operationId !== operationId || entry.seen) {
    throw new VaultError('revision-conflict');
  }

  if (batchProvenUnpublished(entry.write, entry, state.pin.cursor)) {
    addBatchNotice(state.notices, operationId, 'sync_batch_discarded');
    delete state.outbox;
  } else if (!entry.outcomeUnknown) {
    entry.outcomeUnknown = true;
    addBatchNotice(state.notices, operationId, 'sync_batch_pending');
  }
}

export async function requireNoPendingBatch(storage: FileVaultStorage, id: string) {
  const pending = await storage.pending(id);

  if (pending?.protocol === 2) {
    throw new Error('sync_batch_pending');
  }
}

type Outbox = { storage: FileVaultStorage; replica: SyncReplica; id: string; signal: AbortSignal };

export class PendingWriteQuotaError extends Error {
  constructor(cause: VaultHttpError) {
    super('sync_write_quota_exceeded', { cause });
  }
}

export async function acknowledgePending(storage: FileVaultStorage, id: string, operationId: string): Promise<boolean> {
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
      pending?.protocol === 1 &&
      pending.operationId === operationId &&
      error instanceof VaultHttpError &&
      error.status === 413
    ) {
      throw new PendingWriteQuotaError(error);
    }

    if (
      pending?.protocol !== 2 ||
      pending.operationId !== operationId ||
      (!(error instanceof SyncBatchRejected) && !needsRebase)
    ) {
      throw error;
    }

    // A previous push may have committed. Check authenticated history before giving up the outbox.
    await replica.pull(true);

    const accepted = await acknowledgePending(storage, id, operationId);

    if (!accepted) {
      return pending.householdBlocks
        ? settleHouseholdWrite(outbox, operationId, error)
        : settleBatch(outbox, operationId);
    }
  }
}

async function settleHouseholdWrite(outbox: Outbox, operationId: string, error: unknown) {
  const settled = await settleBatch(outbox, operationId);

  if (settled === 'sync_batch_discarded' && error instanceof SyncBatchRejected) {
    throw error.cause;
  }

  return settled;
}

async function settleBatch({ storage, id, signal }: Outbox, operationId: string): Promise<BatchNoticeCode> {
  signal.throwIfAborted();

  await storage.settleRejectedBatch(id, operationId);

  return storage.batchOutcomeUnknown(id, operationId) ? 'sync_batch_pending' : 'sync_batch_discarded';
}

function matchesPendingHead(pin: ReplicaPin, pending: PendingWrite) {
  return (
    pin.cursor === pending.head.cursor &&
    pin.checkpoint === pending.head.checkpoint &&
    pin.epoch === pending.authorization.epoch &&
    pin.generation === syncWriteMembers(pending)[0].envelope.context.key.generation
  );
}

export async function reconcilePendingWrite(outbox: Outbox, pending: PendingWrite) {
  const { storage, replica, id, signal } = outbox;
  const { operationId } = pending;
  const accepted = await acknowledgePending(storage, id, operationId);

  if (accepted || storage.batchOutcomeUnknown(id, operationId)) {
    return;
  }

  const [pin, needsRebase] = await Promise.all([storage.pin(id), storage.requiresRebase(id, operationId)]);

  if (needsRebase && pending.protocol === 1) {
    throw new Error('sync_conflict');
  }

  if (!needsRebase && matchesPendingHead(pin, pending)) {
    try {
      await flushPendingWrite(outbox, operationId);

      return;
    } catch (error) {
      if (error instanceof RetryablePushError) {
        signal.throwIfAborted();

        await storage.recordDeferredPush(id, operationId);

        return;
      }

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

export async function publishLedgerWrite(outbox: Outbox, value: PendingWrite, current: () => void) {
  try {
    await outbox.replica.enqueue(value, current);

    const failure = await flushPendingWrite(outbox, value.operationId);

    if (failure) {
      throw new Error(failure);
    }
  } catch (error) {
    ledgerPushFailure(error, outbox.storage.household);
  }
}

function ledgerPushFailure(error: unknown, household: boolean): never {
  if (error instanceof RetryablePushError) {
    throw error.cause;
  }

  if (
    error instanceof VaultHttpError &&
    error.status === 409 &&
    error.code !== 'nonce_budget_exhausted' &&
    (!household || error.code === 'revision_conflict' || error.code === 'sync_conflict')
  ) {
    throw new Error('sync_conflict', { cause: error });
  }

  throw error;
}
