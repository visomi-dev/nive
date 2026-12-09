import { HttpErrorResponse } from '@angular/common/http';
import { type WritableSignal, untracked } from '@angular/core';
import {
  syncProtocol,
  syncProtocolSelectionSchema,
  syncReadBody,
  syncWatchBody,
  type DataEnvelope,
  type DeviceAction,
  type SyncHead,
  VaultError,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  replicaId,
  signSyncWrite,
  signSyncRequest,
  SyncReplica,
  webCryptoDigest,
  type DeviceCustody,
  type ReplicaStorage,
  type ReplicaTransport,
} from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';
import { firstValueFrom, fromEvent, takeUntil, timer } from 'rxjs';

import type { Session } from '../auth/session/session';
import type { BrowserRealtimeSession } from '../auth/session/browser-realtime-session';
import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { type VaultTarget, validateVaultEnvelope } from './vault-contracts';
import type { VaultResource } from './vault-resource';
import type { VaultRoster } from './example-membership';
import { isSyncConflict } from './vault-sync-conflict';

type TransportOptions = {
  api: Pick<DatabaseHttp, 'vault'>;
  session: Pick<Session, 'token'>;
  path: string;
  crypto: Crypto;
  custody: Pick<DeviceCustody, 'ready' | 'sign'>;
  binding: WrappingContext;
  registry: () => VaultRoster | undefined;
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
  if (registry.objectBackup && registry.phase === 'ready') {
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
  }: {
    storage: ReplicaStorage;
    binding: WrappingContext;
    custody: DeviceCustody;
    view: Window;
    id: string;
  },
  vault: VaultSession,
  { objectId, value, expectedRevision }: { objectId: string; value: string; expectedRevision?: number },
  current: () => void,
) {
  const pin = await storage.pin(id);

  current();

  const previous = await storage.unit(id, objectId);

  current();

  const revision = previous?.context.revision ?? 0;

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
    vault: Pick<VaultSession, 'readEnvelope'>;
    storage: ReplicaStorage;
    minimumEpoch: number;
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
  const { api, path } = options;
  const supported = syncProtocol.supported.filter((version) => version >= syncProtocol.minimum);

  return {
    async pull(head, signal) {
      const registry = options.registry();

      if (!registry) {
        throw new VaultError('unavailable');
      }

      let request: { protocols: readonly number[]; head: SyncHead; limit?: number; authorization?: DeviceAction } = {
        protocols: supported,
        head,
      };

      if (registry.objectBackup) {
        const body = { protocols: supported, head, limit: 100 };
        const authorization = await signedSyncAction(options, registry, (csrf) => syncReadBody(body, csrf), signal);

        request = { ...body, authorization };
      }

      const response = await retryRestore(() => api.vault(`${path}/sync/pull`, request, signal), signal);

      requireSyncProtocol(response, supported);

      return response;
    },
    async push(value, signal) {
      requireSyncProtocol(value, supported);

      // The outbox already binds its version in the signature. Offer that version for this retry.
      const protocols = [value.protocol];
      const response = await api.vault(`${path}/sync/push`, { ...value, protocols }, signal);

      requireSyncProtocol(response, protocols);

      return response;
    },
  };
}

function requireSyncProtocol(response: unknown, offered: readonly number[]): void {
  const selection = syncProtocolSelectionSchema.safeParse(response);

  if (!selection.success || !offered.includes(selection.data.protocol)) {
    throw new VaultError('unsupported-version');
  }
}

type SyncSigner = Pick<TransportOptions, 'session' | 'crypto' | 'custody' | 'binding'>;

async function signedSyncAction(
  { session, crypto, custody, binding }: SyncSigner,
  registry: { key: WrappingContext['key']; epoch: number },
  body: (csrf: string) => unknown,
  signal: AbortSignal,
) {
  if (!custody.ready || registry.key.generation !== binding.key.generation) {
    throw new VaultError('recovery-required');
  }

  const csrf = await session.token();

  return signSyncRequest({ crypto, binding, custody }, registry.epoch, body(csrf), () => signal.throwIfAborted());
}

async function retryRestore(request: () => Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  // Stay inside this pull so the replica can retain verified pages until its atomic commit.
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();

    try {
      const value = await request();

      return value;
    } catch (error) {
      if (!(error instanceof HttpErrorResponse) || error.status !== 429 || attempt === 2) {
        throw error;
      }

      signal.throwIfAborted();
      const seconds = Number(error.headers.get('Retry-After'));
      const wait = seconds > 0 && seconds <= 60 ? Math.ceil(seconds) : 60;

      await firstValueFrom(timer(wait * 1000).pipe(takeUntil(fromEvent(signal, 'abort'))), {
        defaultValue: undefined,
      });
    }
  }
}

export async function readLocalObject(storage: IndexedDbReplicaStorage, id: string, objectId: string) {
  const pending = await storage.pendingEntry(id);
  const staged = pending?.value.envelope.context.objectId === objectId ? pending : undefined;
  const envelope = await (staged ? staged.value.envelope : storage.unit(id, objectId));

  return { envelope, pending: Boolean(pending), draft: staged?.draft && !staged.seen ? staged.value : undefined };
}

export type VaultObject = { text: string | null; revision: number; draft?: string };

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
  return previous?.text === next.text && previous.revision === next.revision && previous.draft === next.draft;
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
  onConflict: (operationId: string) => void;
}) {
  const { storage, replica, id } = access;
  const entry = await storage.pendingEntry(id);
  const pending = entry?.value;

  current();
  onPending(pending?.envelope);

  if (pending && !flush) {
    const staged = pending.envelope.context.objectId === objectId;

    return {
      synced: false as const,
      envelope: staged ? pending.envelope : undefined,
      draft: staged && entry.draft && !entry.seen ? pending.operationId : undefined,
    };
  }

  try {
    await (pending ? replica.flush(backed) : pullVaultPages(replica, backed, current));

    current();
  } catch (error) {
    current();

    if (pending && isSyncConflict(error)) {
      onConflict(pending.operationId);
    }

    throw error;
  }

  const [value, pin] = await Promise.all([storage.unit(id, objectId), backed && storage.pin(id)]);

  current();

  return {
    synced: true as const,
    cursor: pin ? pin.cursor : null,
    envelope: value,
  };
}

export async function acceptSynchronizedReplica(
  { storage, replica, id }: { storage: ReplicaStorage; replica: SyncReplica; id: string },
  objectId: string,
  backed: boolean,
  {
    current,
    open,
    operationId,
  }: {
    current: () => void;
    open: (envelope?: DataEnvelope) => Promise<VaultObject>;
    operationId: string | null;
  },
): Promise<VaultObject> {
  const pending = await storage.pending(id);

  current();

  if (pending?.envelope.context.objectId !== objectId || pending.operationId !== operationId) {
    throw new VaultError('revision-conflict');
  }

  await pullVaultPages(replica, backed, current);

  const envelope = await storage.unit(id, objectId);

  current();

  // Keep the pending write until the synchronized version can actually be opened.
  const object = await open(envelope);

  current();

  await replica.resolve(pending.operationId, null);

  current();

  return object;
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
