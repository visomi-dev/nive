import { HttpErrorResponse } from '@angular/common/http';
import { type WritableSignal, untracked } from '@angular/core';
import {
  isAssistantJobKeyRecord,
  SyncBatchRejected,
  syncWatchBody,
  syncWriteMembers,
  type DataEnvelope,
  VaultError,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  batchProvenUnpublished,
  membershipCrypto,
  replicaId,
  signSyncWrite,
  SyncReplica,
  webCryptoDigest,
  type DeviceCustody,
  type PendingWrite,
  type ReplicaStateCheck,
  type ReplicaStorage,
} from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';
import type { Session } from '@nive/web-angular/auth/session/session';

import type { VaultSession } from '../shared/vault/vault-session';
import type { BrowserRealtimeSession } from '../shared/realtime/browser-realtime-session';

import { type VaultObject, type VaultTarget, validateVaultEnvelope } from './vault-contracts';
import type { VaultResource } from './vault-resource';
import type { VaultRoster } from './example-membership';
import { isSyncConflict } from './vault-sync-conflict';
import {
  publishCheckpoint,
  signedSyncAction,
  vaultTransport,
  type SyncSigner,
  type TransportOptions,
} from './vault-sync-requests';

export { sendSyncRequest, signedSyncAction, type TransportOptions } from './vault-sync-requests';

export function watchBackedVault(
  realtime: BrowserRealtimeSession | null,
  resource: VaultResource,
  target: VaultTarget,
  hints: WritableSignal<number | null>,
  checkBackup: () => void,
): () => void {
  const needsSnapshot = untracked(resource.verifiedCursor) === null;
  const close = realtime?.watchVault(
    () => resource.watchProof(target),
    (cursor) => hints.update((pending) => (pending === 0 || cursor === 0 ? 0 : Math.max(pending ?? 0, cursor))),
    { checkOnFirstConnection: !needsSnapshot },
  );

  let watching = true;

  // A device without a verified snapshot needs a first pull even if the watcher is suspended.
  queueMicrotask(() => {
    if (watching && (!close || resource.verifiedCursor() === null)) {
      checkBackup();
    }
  });

  return () => {
    watching = false;
    close?.();
    hints.set(null);
  };
}

export async function watchBackup(
  session: Session,
  { binding, custody, view, signal }: Pick<SyncSigner, 'binding' | 'custody'> & { view: Window; signal: AbortSignal },
  registry: VaultRoster,
) {
  if (registry.phase === 'ready') {
    return signedSyncAction({ session, binding, custody, crypto: view.crypto }, registry, syncWatchBody, signal);
  }

  return undefined;
}

export async function prepareSyncWrite(
  {
    storage,
    binding,
    custody,
    view,
    id,
    replica,
  }: {
    storage: ReplicaStorage;
    binding: WrappingContext;
    custody: DeviceCustody;
    view: Window;
    id: string;
    replica: SyncReplica;
  },
  vault: VaultSession,
  { objectId, value, expectedRevision }: { objectId: string; value: string; expectedRevision?: number },
  current: () => void,
) {
  const pin = await replica.requireWriter();
  const revision = await storage.revision(id, objectId);

  current();

  await replica.requireWriter(pin);

  current();

  if (expectedRevision !== undefined && expectedRevision !== revision) {
    throw new VaultError('revision-conflict');
  }

  const envelope = await vault.prepare(
    {
      key: binding.key,
      target: binding.key.scope,
      objectId,
      schemaVersion: 1,
      revision: revision + 1,
      kind: 'record',
      previousCheckpoint: pin.checkpoint,
    },
    value,
  );

  current();

  return signSyncWrite(view.crypto, binding, custody, pin, { envelope, current });
}

export function vaultReplica(
  options: TransportOptions & {
    vault: Pick<VaultSession, 'readEnvelope'> & { writer: () => Pick<ReturnType<VaultSession['writer']>, 'reconcile'> };
    storage: ReplicaStorage;
    minimumEpoch: number;
    verifyState?: ReplicaStateCheck;
    current: () => void;
  },
): SyncReplica {
  const { binding, vault, storage, minimumEpoch, crypto, current } = options;
  const { key, ownerId } = binding;

  return new SyncReplica(replicaId(ownerId, key, key.scope), key, key.scope, {
    store: storage,
    transport: vaultTransport(options),
    digest: webCryptoDigest(crypto),
    authenticate: (envelope) => {
      current();
      const registry = options.registry();

      validateVaultEnvelope(binding, envelope, registry?.objectBackup === true && !registry.household);

      return vault.readEnvelope(envelope, false);
    },
    minimumEpoch,
    verifyState: options.verifyState,
    reconcileWriter: (accepted) => vault.writer().reconcile(accepted, current),
    ...(options.membership && {
      checkpoints: {
        crypto: membershipCrypto(crypto),
        membership: options.membership,
        deviceId: binding.deviceId,
        publish: (head, stateDigest, signal) => publishCheckpoint(options, head, stateDigest, signal),
      },
    }),
  });
}

export async function pullVaultPages(replica: SyncReplica, complete: boolean, current: () => void): Promise<void> {
  let more: boolean;

  do {
    const page = await replica.pull(complete);

    current();

    more = page.more;
  } while (more);
}

export async function readLocalObject(storage: IndexedDbReplicaStorage, id: string, objectId: string) {
  const pending = await storage.pendingEntry(id);
  const staged = pending && pendingObject(pending.value, objectId);
  const envelope = await (staged ?? storage.unit(id, objectId));

  return {
    envelope,
    pending: Boolean(pending),
    draft: staged ? editableDraft(pending) : undefined,
  };
}

function editableDraft(entry: Awaited<ReturnType<IndexedDbReplicaStorage['pendingEntry']>>) {
  return entry?.draft && entry.value.writes.length === 1 && !entry.seen && !entry.needsRebase ? entry.value : undefined;
}

export type VaultWriteConflict = {
  operationId: string;
  outcomeUnknown?: boolean;
  quota?: boolean;
  recovery?: true;
  revisionConflict?: true;
  competingSave?: boolean;
};

export async function openReplicaObject(
  binding: WrappingContext,
  vault: Pick<VaultSession, 'readTextEnvelope'>,
  objectId: string,
  envelope?: DataEnvelope,
  draft?: string,
): Promise<VaultObject> {
  if (!envelope || isAssistantJobKeyRecord(envelope.context)) {
    return { text: null, revision: 0 };
  }

  validateObjectEnvelope(binding, objectId, envelope);

  const clear = await vault.readTextEnvelope(envelope);
  const { kind, revision } = envelope.context;

  return { text: kind === 'tombstone' ? null : clear, revision, draft };
}

export function sameReplicaObject(previous: VaultObject | null, next: VaultObject): boolean {
  return (
    previous?.text === next.text &&
    previous.revision === next.revision &&
    previous.draft === next.draft &&
    JSON.stringify(previous.layout?.index.blocks) === JSON.stringify(next.layout?.index.blocks)
  );
}

export async function synchronizeVaultReplica({
  access,
  objectId,
  flush,
  backed,
  current,
  onPending,
  onConflict,
}: {
  access: { storage: IndexedDbReplicaStorage; replica: SyncReplica; id: string };
  objectId: string;
  flush: boolean;
  backed: boolean;
  current: () => void;
  onPending: (envelope?: DataEnvelope) => void;
  onConflict: (conflict: VaultWriteConflict) => void;
}) {
  const { storage, replica, id } = access;
  const entry = await storage.pendingEntry(id);
  const pending = entry?.value;

  current();
  onPending(pending && syncWriteMembers(pending)[0].envelope);

  if (pending && !flush) {
    const envelope = pendingObject(pending, objectId);

    return {
      synced: false as const,
      envelope,
      draft: envelope ? editableDraft(entry)?.operationId : undefined,
    };
  }

  try {
    await (pending ? flushVaultWrite(access, pending, backed, current) : pullVaultPages(replica, backed, current));

    current();
  } catch (error) {
    current();

    if (pending && isPendingWriteConflict(error)) {
      const conflict = await describeVaultConflict(storage, id, objectId, pending, error);

      current();

      onConflict(conflict);
    }

    throw error instanceof SyncBatchRejected ? error.cause : error;
  }

  const [value, pin] = await Promise.all([storage.unit(id, objectId), backed && storage.pin(id)]);

  current();

  return {
    synced: true as const,
    cursor: pin ? pin.cursor : null,
    envelope: value,
  };
}

async function describeVaultConflict(
  storage: IndexedDbReplicaStorage,
  id: string,
  objectId: string,
  pending: PendingWrite,
  error: unknown,
): Promise<VaultWriteConflict> {
  const unknown = await batchOutcomeUnknown(storage, id, pending);
  const conflict = vaultWriteConflict(pending.operationId, unknown, error);
  const saved = await (!unknown && !conflict.quota && competingSave(storage, id, objectId, pending));

  return saved ? { ...conflict, competingSave: true } : conflict;
}

async function competingSave(storage: IndexedDbReplicaStorage, id: string, objectId: string, pending: PendingWrite) {
  const root = syncWriteMembers(pending).find(({ envelope }) => envelope.context.objectId === objectId);

  if (!root) {
    return false;
  }

  const committed = await storage.revision(id, objectId);

  return committed > root.expectedRevision;
}

function vaultWriteConflict(operationId: string, outcomeUnknown: boolean, error: unknown): VaultWriteConflict {
  const cause = error instanceof SyncBatchRejected ? error.cause : error;

  return {
    operationId,
    outcomeUnknown,
    quota: isQuotaRejection(error),
    ...(isSyncConflict(cause) && { revisionConflict: true }),
  };
}

function isPendingWriteConflict(error: unknown): boolean {
  return error instanceof SyncBatchRejected || isSyncConflict(error);
}

function isQuotaRejection(error: unknown): boolean {
  return error instanceof SyncBatchRejected && error.cause instanceof HttpErrorResponse && error.cause.status === 413;
}

export async function batchOutcomeUnknown(storage: IndexedDbReplicaStorage, id: string, pending: PendingWrite) {
  const pin = await storage.pin(id);
  const entry = await storage.pendingEntry(id);

  return entry?.value.operationId !== pending.operationId || !batchProvenUnpublished(pending, entry, pin.cursor);
}

async function flushVaultWrite(
  { storage, replica, id }: { storage: IndexedDbReplicaStorage; replica: SyncReplica; id: string },
  pending: PendingWrite,
  backed: boolean,
  current: () => void,
) {
  const { operationId } = pending;
  const previouslySeen = await storage.pendingSeen(id, operationId);
  const skipPush = await (previouslySeen || storage.requiresRebase(id, operationId));
  let conflict: Error | undefined;

  if (!skipPush) {
    try {
      await replica.flush(backed, operationId);

      return;
    } catch (error) {
      // The server checks the signed head and object revision. Fetch the new base if it rejects them.
      const refresh = isPendingWriteConflict(error);

      if (!refresh) {
        throw error;
      }

      conflict = error instanceof Error || error instanceof HttpErrorResponse ? error : undefined;
    }
  }

  // A reopened replica still needs to reconcile its writer before clearing a confirmed outbox entry.
  await pullVaultPages(replica, backed, current);

  const seen = await storage.pendingSeen(id, operationId);

  if (!seen) {
    throw conflict ?? new VaultError('revision-conflict');
  }

  await storage.acknowledged(id, operationId);
}

export async function acceptSynchronizedReplica(
  { storage, replica, id }: { storage: IndexedDbReplicaStorage; replica: SyncReplica; id: string },
  objectId: string,
  backed: boolean,
  {
    current,
    open,
    operationId,
    draft,
  }: {
    current: () => void;
    open: (envelope: DataEnvelope | undefined) => Promise<VaultObject>;
    operationId: string | null;
    draft?: { id: string; key: string; envelope: DataEnvelope | DataEnvelope[] };
  },
): Promise<{ object: VaultObject; hadDraftAssociation: boolean }> {
  const pending = await storage.pending(id);

  current();

  if (pending?.operationId !== operationId) {
    throw new VaultError('revision-conflict');
  }

  await pullVaultPages(replica, backed, current);

  const envelope = await storage.unit(id, objectId);

  current();

  // Keep the pending write until the synchronized version can actually be opened.
  const object = await open(envelope);

  current();

  let hadDraftAssociation = false;

  if (draft) {
    const associated = await storage.resolve(id, pending.operationId, null, false, { ...draft, current });

    hadDraftAssociation = associated === true;
  } else {
    const seen = await storage.pendingSeen(id, pending.operationId);

    if (seen) {
      await storage.acknowledged(id, pending.operationId);
    } else {
      await replica.resolve(pending.operationId, null);
    }
  }

  current();

  return { object, hadDraftAssociation };
}

function pendingObject(pending: PendingWrite, objectId: string) {
  return syncWriteMembers(pending).find(({ envelope }) => envelope.context.objectId === objectId)?.envelope;
}

export type OpenMode = 'sync' | 'verify' | 'local';

export function finishLocalOpen(
  mode: OpenMode,
  pin: Uint8Array | undefined,
  { sync, verify }: { sync: () => Promise<void>; verify: () => Promise<void> },
): Promise<void> | undefined {
  if (!pin && mode === 'sync') {
    return sync();
  }

  return mode === 'local' ? undefined : verify();
}

export function validateObjectEnvelope(
  binding: WrappingContext | undefined,
  objectId: string,
  envelope: DataEnvelope,
): void {
  validateVaultEnvelope(binding, envelope);

  if (envelope.context.objectId !== objectId) {
    throw new VaultError('corrupt');
  }
}
