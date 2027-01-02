import { personalLedgerObjectId } from '@nive/finance';
import { householdLedgerObjectId } from '@nive/household';
import type { WrappingContext } from '@visomi-stack/shared-db';
import { replicaId } from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';

export function personalVaultDraftKey(replica: string, deviceId: string): string {
  return JSON.stringify([replica, deviceId, personalLedgerObjectId]);
}

export function keptChangeDraftKey(replica: string, deviceId: string, objectId: string): string {
  return JSON.stringify([replica, deviceId, objectId, 'kept-change-v1']);
}

export function keptChangeDraftKeys(replica: string, deviceId: string): string[] {
  return [personalLedgerObjectId, householdLedgerObjectId].map((objectId) =>
    keptChangeDraftKey(replica, deviceId, objectId),
  );
}

export async function hasKeptChangeDetails(
  storage: IndexedDbReplicaStorage,
  { ownerId, key, deviceId }: WrappingContext,
) {
  const replica = replicaId(ownerId, key, key.scope);
  const details = await Promise.all(
    keptChangeDraftKeys(replica, deviceId).map((draft) => storage.localDraft(draft)),
  ).catch(() => undefined);

  return !details || details.some(Boolean);
}

export async function removeOrphanedReviewCopies(storage: IndexedDbReplicaStorage, replica: string, deviceId: string) {
  await storage.removeLocalDrafts(keptChangeDraftKeys(replica, deviceId), {
    replicaId: replica,
    primaryDraftKey: personalVaultDraftKey(replica, deviceId),
  });
}

export async function removeRetiredReviewCopies(
  database: IndexedDbReplicaStorage,
  replica: string,
  deviceIds: readonly string[],
) {
  await database.removeLocalDrafts(deviceIds.flatMap((deviceId) => keptChangeDraftKeys(replica, deviceId)));
}

export async function removeUnlinkedReviewCopies(
  database: { replica: (ownerId: string, signal: AbortSignal) => Promise<IndexedDbReplicaStorage> },
  binding: WrappingContext,
  signal: AbortSignal,
) {
  const storage = await database.replica(binding.ownerId, signal);

  try {
    signal.throwIfAborted();

    await removeRetiredReviewCopies(storage, replicaId(binding.ownerId, binding.key, binding.key.scope), [
      binding.deviceId,
    ]);
  } finally {
    storage.close();
  }
}
