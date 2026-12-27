import { HttpErrorResponse } from '@angular/common/http';
import { type WritableSignal, untracked } from '@angular/core';
import {
  isTerminalSyncBatchRejection,
  SyncBatchRejected,
  syncBatchPushTimeoutMs,
  syncNonceBudgetExhausted,
  syncProtocol,
  syncProtocolSelectionSchema,
  syncReadBody,
  syncWatchBody,
  syncStateBody,
  syncWriteMembers,
  type DataEnvelope,
  type SyncHead,
  VaultError,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  batchProvenUnpublished,
  membershipCrypto,
  replicaId,
  signSyncWrite,
  signSyncRequest,
  SyncReplica,
  webCryptoDigest,
  type DeviceCustody,
  type PendingWrite,
  type ReplicaStateCheck,
  type ReplicaStorage,
  type ReplicaTransport,
} from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';
import type { Session } from '@nive/web-angular/auth/session/session';

import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';
import { retryVaultRequest } from '../shared/db/vault-retry';
import type { BrowserRealtimeSession } from '../shared/realtime/browser-realtime-session';

import { type VaultObject, type VaultTarget, validateVaultEnvelope } from './vault-contracts';
import type { VaultResource } from './vault-resource';
import type { VaultRoster, VerifiedMembership } from './example-membership';
import { isSyncConflict } from './vault-sync-conflict';

export type TransportOptions = {
  api: Pick<DatabaseHttp, 'vault'> & Partial<Pick<DatabaseHttp, 'waitForLimit'>>;
  session: Pick<Session, 'token'>;
  path: string;
  crypto: Crypto;
  custody: Pick<DeviceCustody, 'ready' | 'sign'> & Partial<Pick<DeviceCustody, 'withCurrentBinding'>>;
  binding: WrappingContext;
  registry: () => VaultRoster | undefined;
  membership?: () => VerifiedMembership | undefined;
};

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
      validateVaultEnvelope(binding, envelope);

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

function vaultTransport(options: TransportOptions): ReplicaTransport {
  const supported = syncProtocol.supported.filter((version) => version >= syncProtocol.minimum);

  return {
    async pull(head, signal, capacity) {
      const registry = options.registry();

      if (!registry) {
        throw new VaultError('unavailable');
      }

      const body = {
        protocols: supported,
        head,
        limit: registry.objectBackup ? 100 : 25,
        writerState: true as const,
        ...(capacity && { capacity }),
        ...(options.membership && { signedState: true as const }),
      };
      const authorization = await signedSyncAction(options, registry, (csrf) => syncReadBody(body, csrf), signal);
      const request = { ...body, authorization };

      // Stay inside the pull so verified pages remain available for the replica's atomic commit.
      const pull = () => sendSyncRequest(options, 'pull', request, signal);
      const response = await retryVaultRequest(pull, signal, options.api.waitForLimit);

      requireSyncProtocol(response, supported);

      return response;
    },
    async push(value, signal) {
      requireSyncProtocol(value, supported);

      const request = { ...value, protocols: [value.protocol] };

      if (value.authorization.deviceId !== options.binding.deviceId) {
        throw new VaultError('revision-conflict');
      }

      const timeout = value.protocol === 2 ? syncBatchPushTimeoutMs : undefined;
      const push = () => sendSyncRequest(options, 'push', request, signal, timeout);
      const response = await retryVaultRequest(push, signal, options.api.waitForLimit).catch((error: unknown) => {
        let rejection = error;

        if (
          error instanceof HttpErrorResponse &&
          error.status === 409 &&
          error.error?.error === syncNonceBudgetExhausted
        ) {
          rejection = new VaultError('nonce-budget-exhausted');
        }

        if (
          value.protocol === 2 &&
          error instanceof HttpErrorResponse &&
          error.status === 400 &&
          ['request_invalid', 'sync_protocol_unsupported', 'sync_protocol_mismatch'].includes(error.error?.error)
        ) {
          rejection = new VaultError('unsupported-version');
        }

        const terminalBatch =
          value.protocol === 2 && error instanceof HttpErrorResponse && isTerminalSyncBatchRejection(error.status);

        if (error instanceof HttpErrorResponse && (error.status === 413 || terminalBatch)) {
          throw new SyncBatchRejected(rejection);
        }

        throw rejection;
      });

      requireSyncProtocol(response, request.protocols);

      return response;
    },
  };
}

export function sendSyncRequest(
  { api, path, custody }: TransportOptions,
  action: 'pull' | 'push' | 'checkpoint' | 'activity',
  request: unknown,
  signal: AbortSignal,
  timeoutMs?: number,
) {
  const endpoint = `${path}/sync/${action}`;
  // Each activity page is signed with current custody. Its read-only fetch does not need to hold the storage lock.
  const fence = action === 'activity' ? undefined : custody.withCurrentBinding?.bind(custody);

  if (fence) {
    return api.vault(endpoint, request, signal, 'POST', { timeoutMs, fence });
  }

  return timeoutMs ? api.vault(endpoint, request, signal, 'POST', timeoutMs) : api.vault(endpoint, request, signal);
}

async function publishCheckpoint(options: TransportOptions, head: SyncHead, stateDigest: string, signal: AbortSignal) {
  const { binding, crypto, custody } = options;
  const membership = options.membership?.();
  const registry = options.registry();

  if (
    !membership ||
    registry?.phase !== 'ready' ||
    registry.key.generation !== binding.key.generation ||
    registry.epoch !== membership.head.pin.epoch
  ) {
    return;
  }

  const proof = { head, stateDigest, membershipCheckpoint: membership.head.pin.checkpoint };
  const authorization = await signSyncRequest({ crypto, binding, custody }, registry.epoch, syncStateBody(proof), () =>
    signal.throwIfAborted(),
  );

  await sendSyncRequest(options, 'checkpoint', { ...proof, authorization }, signal).catch((error: unknown) => {
    if (
      signal.aborted ||
      !(error instanceof HttpErrorResponse) ||
      (error.status !== 0 && error.status !== 409 && error.status !== 429 && error.status < 500)
    ) {
      throw error;
    }
  });
}

function requireSyncProtocol(response: unknown, offered: readonly number[]): void {
  const selection = syncProtocolSelectionSchema.safeParse(response);

  if (!selection.success || !offered.includes(selection.data.protocol)) {
    throw new VaultError('unsupported-version');
  }
}

type SyncSigner = Pick<TransportOptions, 'session' | 'crypto' | 'custody' | 'binding'>;

export async function signedSyncAction(
  { session, crypto, custody, binding }: SyncSigner,
  registry: { key: WrappingContext['key']; epoch: number },
  body: (csrf: string) => unknown,
  signal: AbortSignal,
) {
  if (!custody.ready) {
    throw new VaultError('device-approval-required');
  }

  if (registry.key.generation !== binding.key.generation) {
    throw new VaultError('recovery-required');
  }

  const csrf = await session.token();

  return signSyncRequest({ crypto, binding, custody }, registry.epoch, body(csrf), () => signal.throwIfAborted());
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
  return entry?.draft && entry.value.protocol === 1 && !entry.seen && !entry.needsRebase ? entry.value : undefined;
}

export type VaultWriteConflict = { operationId: string; outcomeUnknown?: boolean; quota?: boolean; recovery?: true };

export async function openReplicaObject(
  binding: WrappingContext,
  vault: VaultSession,
  objectId: string,
  envelope?: DataEnvelope,
  draft?: string,
): Promise<VaultObject> {
  if (!envelope) {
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
  refreshWriteConflict = false,
  current,
  onPending,
  onConflict,
}: {
  access: { storage: IndexedDbReplicaStorage; replica: SyncReplica; id: string };
  objectId: string;
  flush: boolean;
  backed: boolean;
  refreshWriteConflict?: boolean;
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
    await (pending
      ? flushVaultWrite(access, pending, backed, current, refreshWriteConflict)
      : pullVaultPages(replica, backed, current));

    current();
  } catch (error) {
    current();

    if (pending && isPendingWriteConflict(pending, error)) {
      const outcomeUnknown = await batchOutcomeUnknown(storage, id, pending);

      current();
      onConflict({ operationId: pending.operationId, outcomeUnknown, quota: isQuotaRejection(error) });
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

function isPendingWriteConflict(pending: PendingWrite, error: unknown): boolean {
  const unsupported = error instanceof VaultError && error.code === 'unsupported-version';
  const batchRejected = pending.protocol === 2 && (error instanceof SyncBatchRejected || unsupported);

  return batchRejected || isQuotaRejection(error) || isSyncConflict(error);
}

function isQuotaRejection(error: unknown): boolean {
  return error instanceof SyncBatchRejected && error.cause instanceof HttpErrorResponse && error.cause.status === 413;
}

export async function batchOutcomeUnknown(storage: IndexedDbReplicaStorage, id: string, pending: PendingWrite) {
  if (pending.protocol !== 2) {
    return false;
  }

  const pin = await storage.pin(id);
  const entry = await storage.pendingEntry(id);

  return entry?.value.operationId !== pending.operationId || !batchProvenUnpublished(pending, entry, pin.cursor);
}

async function flushVaultWrite(
  { storage, replica, id }: { storage: IndexedDbReplicaStorage; replica: SyncReplica; id: string },
  pending: PendingWrite,
  backed: boolean,
  current: () => void,
  refreshWriteConflict: boolean,
) {
  const { operationId } = pending;
  const previouslySeen = await storage.pendingSeen(id, operationId);

  if (previouslySeen) {
    await storage.acknowledged(id, operationId);

    return;
  }

  const needsRebase = await storage.requiresRebase(id, operationId);
  let conflict: Error | undefined;

  if (!needsRebase) {
    try {
      await replica.flush(backed);

      return;
    } catch (error) {
      // The server checks the signed head and object revision. Fetch the new base if it rejects them.
      const refresh = (refreshWriteConflict || pending.protocol === 2) && isPendingWriteConflict(pending, error);

      if (!refresh && !isQuotaRejection(error)) {
        throw error;
      }

      conflict = error instanceof Error || error instanceof HttpErrorResponse ? error : undefined;
    }
  }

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
