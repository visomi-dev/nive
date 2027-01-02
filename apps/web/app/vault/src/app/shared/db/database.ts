import type * as VaultStorage from '@visomi-stack/web-frontend-db/storage';
import { DOCUMENT } from '@angular/common';
import {
  DestroyRef,
  InjectionToken,
  Service,
  computed,
  effect,
  inject,
  signal as state,
  untracked,
} from '@angular/core';
import { VaultError, type KeyDomain, type WrappingContext } from '@visomi-stack/shared-db';
import { Session, localVaultOwner } from '@nive/web-angular/auth/session/session';
import { replicaId } from '@visomi-stack/web-frontend-db';
import { DocumentWork } from '@nive/web-angular/shared/document-work';

import { localDataGeneration } from '../storage/local-data';
import { VaultSyncStatus } from '../vault/vault-sync-status';

export const VAULT_DATABASE_NAMESPACE = new InjectionToken<string>('VaultDatabaseNamespace');
const databaseOpenTimeoutMs = 15_000;

type VolatilePhase = 'queued' | 'retry' | 'blocked';
type OwnedReplica = { binding: WrappingContext; replica: VaultStorage.ReplicaMemory };

/** Lazy browser database facade. Consumers own their connections; no plaintext or raw keys enter this service. */
@Service()
export class ClientDatabase {
  private readonly document = inject(DOCUMENT);
  private readonly session = inject(Session);
  private readonly destroyRef = inject(DestroyRef);
  private readonly documentWork = inject(DocumentWork);
  private readonly syncStatus = inject(VaultSyncStatus);
  private readonly namespace = inject(VAULT_DATABASE_NAMESPACE, { optional: true });

  // A failed revalidation can temporarily change status while the same full account is still present.
  private readonly owner = computed(() => {
    const snapshot = this.session.snapshot?.();

    return snapshot?.access === 'full' ? snapshot.user?.id : localVaultOwner(this.session);
  });

  private readonly memory = new Map<string, OwnedReplica>();
  private readonly pending = state<ReadonlyMap<string, { ownerId: string; phase: VolatilePhase }>>(new Map());

  readonly hasVolatileWrite = computed(() => {
    const owner = this.owner();

    return owner !== undefined && [...this.pending().values()].some((entry) => entry.ownerId === owner);
  });
  private readonly protectDocumentWork = this.documentWork.protect(this.hasVolatileWrite, this.destroyRef);
  private readonly disposeOnDestroy = this.destroyRef.onDestroy(() => this.discardMemory());

  readonly volatileNotice = computed(() => {
    const owner = this.owner();
    const online = this.syncStatus.networkOnline();

    return [...this.pending().values()].some(
      (entry) => entry.ownerId === owner && (!online || entry.phase !== 'queued'),
    );
  });

  volatileWrite(id: string): boolean {
    return this.pending().has(id);
  }

  volatileRetryBlocked(id: string): boolean {
    return this.pending().get(id)?.phase === 'blocked';
  }

  volatileSendFailed(id: string, retry: boolean): void {
    const phase = retry ? 'retry' : 'blocked';

    this.pending.update((current) => {
      const entry = current.get(id);

      if (!entry || entry.phase === 'blocked' || entry.phase === phase) {
        return current;
      }

      return new Map(current).set(id, { ...entry, phase });
    });
  }

  discardReplica(ownerId: string, key: Omit<KeyDomain, 'generation'>): void {
    this.disposeReplica(replicaId(ownerId, key, key.scope));
  }

  discardWorkspace(ownerId: string | undefined, tenantId: string, scopeId: string): void {
    for (const [id, { binding }] of this.memory) {
      const { scope } = binding.key;
      const sameScope = scope.kind === 'resource' && scope.tenantId === tenantId && scope.resourceId === scopeId;

      if (binding.ownerId === ownerId && sameScope) {
        this.disposeReplica(id);
      }
    }
  }

  discardMemory(): void {
    for (const id of this.memory.keys()) {
      this.disposeReplica(id);
    }
  }

  vault(ownerId: string, signal?: AbortSignal) {
    const namespace = this.namespace;
    const owner = `g${localDataGeneration}:${ownerId}`;

    return this.open(
      ownerId,
      (sdk, factory) =>
        sdk.IndexedDbVaultStorage.open(factory, namespace ? `${owner}:${namespace}` : owner, {
          localPasskeys: true,
        }),
      signal,
    );
  }

  replica(ownerId: string, signal?: AbortSignal, binding?: WrappingContext) {
    return this.open(
      ownerId,
      async (sdk, factory) => {
        const storage = await sdk.IndexedDbReplicaStorage.open(factory, `g${localDataGeneration}:${ownerId}`);

        if (binding && !signal?.aborted) {
          this.useReplicaMemory(sdk, storage, binding);
        }

        return storage;
      },
      signal,
    );
  }

  async enableReplicaMemory(
    storage: VaultStorage.IndexedDbReplicaStorage,
    binding: WrappingContext,
    signal: AbortSignal,
  ) {
    const sdk = await import('@visomi-stack/web-frontend-db/storage');

    signal.throwIfAborted();
    this.useReplicaMemory(sdk, storage, binding);
  }

  private disposeReplica(id: string): void {
    this.memory.get(id)?.replica.dispose();
    this.memory.delete(id);
  }

  private useReplicaMemory(
    sdk: typeof VaultStorage,
    storage: VaultStorage.IndexedDbReplicaStorage,
    binding: WrappingContext,
  ): void {
    const { ownerId, key, deviceId } = binding;

    if (this.destroyRef.destroyed || this.owner() !== ownerId) {
      return;
    }

    const id = replicaId(ownerId, key, key.scope);
    let entry = this.memory.get(id);

    if (entry && entry.binding.deviceId !== deviceId) {
      this.disposeReplica(id);
      entry = undefined;
    }

    if (!entry) {
      const replica = new sdk.ReplicaMemory(id, (pending) => {
        this.pending.update((current) => {
          if (current.has(id) === pending) {
            return current;
          }

          const next = new Map(current);

          if (pending) {
            next.set(id, { ownerId, phase: 'queued' });
          } else {
            next.delete(id);
          }

          return next;
        });
      });

      entry = { replica, binding };
      this.memory.set(id, entry);
    }

    storage.useMemory?.(entry.replica);
  }

  private async open<T extends { close: () => void }>(
    ownerId: string,
    create: (sdk: typeof VaultStorage, factory: IDBFactory) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const factory = this.document.defaultView?.indexedDB;
    const version = this.session.operationVersion();
    const current = () =>
      !this.destroyRef.destroyed &&
      !signal?.aborted &&
      localVaultOwner(this.session) === ownerId &&
      this.session.operationVersion() === version;

    if (!factory || !current()) {
      throw new VaultError('unavailable');
    }

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A native open queued behind another request can remain pending without a blocked event.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new VaultError(current() ? 'unavailable' : 'stale-operation'));
      }, databaseOpenTimeoutMs);
    });
    const opening = import('@visomi-stack/web-frontend-db/storage').then(async (sdk) => {
      if (timedOut || !current()) {
        throw new VaultError('stale-operation');
      }

      const storage = await create(sdk, factory);

      if (timedOut || !current()) {
        storage.close();

        throw new VaultError('stale-operation');
      }

      return storage;
    });

    try {
      const storage = await Promise.race([opening, timeout]);

      return storage;
    } finally {
      clearTimeout(timer);
    }
  }

  private readonly discardAfterAccountChange = effect(() => {
    const owner = this.owner();

    untracked(() => {
      for (const [id, entry] of this.memory) {
        if (entry.binding.ownerId !== owner) {
          this.disposeReplica(id);
        }
      }
    });
  });

  private readonly protectVolatileWrite = effect((onCleanup) => {
    const view = this.document.defaultView;

    if (!view || !this.hasVolatileWrite()) {
      return;
    }

    const preventUnload = (event: BeforeUnloadEvent) => {
      if (this.hasVolatileWrite()) {
        event.preventDefault();
      }
    };

    view.addEventListener('beforeunload', preventUnload);
    onCleanup(() => view.removeEventListener('beforeunload', preventUnload));
  });
}
