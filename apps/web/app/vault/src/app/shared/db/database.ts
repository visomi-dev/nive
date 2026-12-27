import type * as VaultStorage from '@visomi-stack/web-frontend-db/storage';
import { DOCUMENT } from '@angular/common';
import { DestroyRef, InjectionToken, Service, inject } from '@angular/core';
import { VaultError } from '@visomi-stack/shared-db';
import { Session, localVaultOwner } from '@nive/web-angular/auth/session/session';

import { localDataGeneration } from '../storage/local-data';

export const VAULT_DATABASE_NAMESPACE = new InjectionToken<string>('VaultDatabaseNamespace');
const databaseOpenTimeoutMs = 15_000;

/** Lazy browser database facade. Consumers own their connections; no plaintext or raw keys enter this service. */
@Service()
export class ClientDatabase {
  private readonly document = inject(DOCUMENT);
  private readonly session = inject(Session);
  private readonly destroyRef = inject(DestroyRef);
  private readonly namespace = inject(VAULT_DATABASE_NAMESPACE, { optional: true });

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

  replica(ownerId: string, signal?: AbortSignal) {
    return this.open(
      ownerId,
      (sdk, factory) => sdk.IndexedDbReplicaStorage.open(factory, `g${localDataGeneration}:${ownerId}`),
      signal,
    );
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
}
