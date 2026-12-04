import { HttpErrorResponse } from '@angular/common/http';
import {
  createOperationId,
  syncReadBody,
  syncWatchBody,
  syncWriteSchema,
  type DataEnvelope,
  type SyncHead,
  VaultError,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  encodeBytes,
  replicaId,
  SyncReplica,
  type DeviceCustody,
  type ReplicaStorage,
  type ReplicaTransport,
} from '@visomi-stack/web-frontend-db';
import { firstValueFrom, fromEvent, takeUntil, timer } from 'rxjs';

import type { Session } from '../auth/session/session';
import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { validateVaultEnvelope } from './vault-contracts';
import type { VaultRoster } from './example-membership';
import { isSyncConflict } from './vault-sync-conflict';

type TransportOptions = {
  api: DatabaseHttp;
  session: Session;
  path: string;
  crypto: Crypto;
  custody: DeviceCustody;
  binding: WrappingContext;
  registry: () => VaultRoster | undefined;
};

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

async function signSyncWrite(
  crypto: Crypto,
  binding: WrappingContext,
  custody: DeviceCustody,
  { cursor, checkpoint, epoch }: SyncHead & { epoch: number },
  { envelope, current }: { envelope: DataEnvelope; current: () => void },
) {
  const operationId = createOperationId(crypto);
  const body = {
    protocol: 1 as const,
    operationId,
    expectedRevision: envelope.context.revision - 1,
    head: { cursor, checkpoint },
    envelope,
  };
  const bodyHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body)));

  current();

  const authorization = await custody.sign({
    key: binding.key,
    deviceId: binding.deviceId,
    operationId,
    epoch,
    action: 'sync',
    bodyHash: encodeBytes(new Uint8Array(bodyHash)),
  });

  return syncWriteSchema.parse({ ...body, authorization });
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
    vault: VaultSession;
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
    crypto,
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

  return {
    async pull(head, signal) {
      const body = { protocol: 1 as const, head, limit: 100 };

      const registry = options.registry();

      if (!registry) {
        throw new VaultError('unavailable');
      }

      if (!registry.objectBackup) {
        return retryRestore(() => api.vault(`${path}/sync/pull`, { protocol: body.protocol, head }, signal), signal);
      }

      const authorization = await signedSyncAction(options, registry, (csrf) => syncReadBody(body, csrf), signal);

      return retryRestore(() => api.vault(`${path}/sync/pull`, { ...body, authorization }, signal), signal);
    },
    push: (value, signal) => api.vault(`${path}/sync/push`, value, signal),
  };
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
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body(csrf))));

  signal.throwIfAborted();

  const proof = await custody.sign({
    key: binding.key,
    deviceId: binding.deviceId,
    epoch: registry.epoch,
    operationId: createOperationId(crypto),
    action: 'sync',
    bodyHash: encodeBytes(new Uint8Array(digest)),
  });

  signal.throwIfAborted();

  return proof;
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

export async function readLocalObject(
  storage: ReplicaStorage,
  id: string,
  objectId: string,
  includePending = true,
): Promise<{ envelope?: DataEnvelope; pending: boolean }> {
  const pending = await (includePending && storage.pending(id));
  const staged = pending && pending.envelope.context.objectId === objectId;
  const envelope = await (staged ? pending.envelope : storage.unit(id, objectId));

  return { envelope, pending: Boolean(pending) };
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
  access: { storage: ReplicaStorage; replica: SyncReplica; id: string };
  objectId: string;
  flush: boolean;
  backed: boolean;
  current: () => void;
  onPending: (envelope?: DataEnvelope) => void;
  onConflict: () => void;
}) {
  const { storage, replica, id } = access;
  const pending = await storage.pending(id);

  current();
  onPending(pending?.envelope);

  if (pending && !flush) {
    const envelope = pending.envelope.context.objectId === objectId ? pending.envelope : undefined;

    return { synced: false as const, envelope };
  }

  try {
    await (pending ? replica.flush(backed) : pullVaultPages(replica, backed, current));

    current();
  } catch (error) {
    current();

    if (isSyncConflict(error)) {
      onConflict();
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
    display,
    operationId,
  }: {
    current: () => void;
    display: (envelope?: DataEnvelope) => Promise<void>;
    operationId?: string;
  },
): Promise<void> {
  const pending = await storage.pending(id);

  current();

  if (pending?.envelope.context.objectId !== objectId || (operationId && pending.operationId !== operationId)) {
    throw new VaultError('revision-conflict');
  }

  await pullVaultPages(replica, backed, current);

  const { envelope } = await readLocalObject(storage, id, objectId, false);

  current();

  // Keep the pending write until the synchronized version can actually be opened.
  await display(envelope);

  await replica.resolve(pending.operationId, null);

  current();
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
