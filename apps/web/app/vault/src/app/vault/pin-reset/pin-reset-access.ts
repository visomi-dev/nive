import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';
import { Session, localVaultOwner } from '@nive/web-angular/auth/session/session';
import { VaultError } from '@visomi-stack/shared-db';

import { hasKeptChangeDetails } from '../../db/kept-change-storage';
import { vaultLocalKey, type VaultTarget } from '../../db/vault-contracts';
import { preflightVaultPin, type DeviceDraftConsent } from '../../db/vault-pin-recovery';
import { VaultProfile } from '../../db/vault-profile';
import { ClientDatabase } from '../../shared/db/database';
import { DatabaseHttp } from '../../shared/db/http';
import { openLocalVault } from '../../shared/vault/local-unlock';
import { VaultSession } from '../../shared/vault/vault-session';

export class PinResetOffline extends Error {}

@Service({ autoProvided: false })
export class VaultPinResetAccess {
  private readonly document = inject(DOCUMENT);
  private readonly session = inject(Session);
  private readonly database = inject(ClientDatabase);
  private readonly api = inject(DatabaseHttp);
  private readonly vault = inject(VaultSession);
  private readonly profile = inject(VaultProfile);

  async verify(signal: AbortSignal): Promise<void> {
    this.identity(signal);

    await this.api.vault('/recovery-authentication', undefined, signal);
  }

  async check(target: VaultTarget, words: string, signal: AbortSignal, consent?: DeviceDraftConsent) {
    const { ownerId, view } = this.identity(signal);
    const vault = await this.database.vault(ownerId, signal);
    let replica: Awaited<ReturnType<ClientDatabase['replica']>> | undefined;
    let closed = false;
    const close = () => {
      if (closed) {
        return;
      }

      closed = true;
      signal.removeEventListener('abort', close);
      replica?.close();
      vault.close();
    };

    try {
      signal.throwIfAborted();

      const opened = await this.database.replica(ownerId, signal);

      replica = opened;
      signal.throwIfAborted();
      signal.addEventListener('abort', close, { once: true });

      const result = await preflightVaultPin(
        { api: this.api, vault, replica, ownerId, target, origin: view.location.origin, signal },
        words,
        consent,
      );

      if (result.status === 'blocked') {
        close();

        return result;
      }

      const previous = await vault.getLatestKey(ownerId, vaultLocalKey(target)).catch(() => undefined);
      const reviewDetailsAtRisk = await (!previous || hasKeptChangeDetails(opened, previous.context));

      return {
        ...result,
        ...(reviewDetailsAtRisk && { reviewDetailsAtRisk: true }),
        commit: async (pin: Uint8Array) => {
          const committed = await result.commit(pin);

          if (committed.status === 'committed') {
            this.database.discardReplica?.(ownerId, committed.recipient.key);
            this.vault.dropWaitingFor(committed.recipient);
          }

          return committed;
        },
        cancel: () => {
          result.cancel();
          close();
        },
      };
    } catch (error) {
      close();

      throw error;
    }
  }

  async hasPasskey(target: VaultTarget) {
    const primary = await this.vault.localLatestBinding(vaultLocalKey(target));

    if (!primary || primary.method === 'passkey-prf') {
      return Boolean(primary);
    }

    const alternate = await this.vault.localAlternate(primary);

    return alternate?.method === 'passkey-prf';
  }

  async open(target: VaultTarget, method: 'pin-argon2id' | 'passkey-prf', signal: AbortSignal, pin?: Uint8Array) {
    const { ownerId, view } = this.identity(signal, false);
    const { storage } = await openLocalVault({
      vault: this.vault,
      database: this.database,
      key: vaultLocalKey(target),
      rpId: this.profile.rpId(),
      pin,
      allowPasskey: method === 'passkey-prf',
      view,
      method,
      ownerId,
      signal,
      current: () => signal.throwIfAborted(),
    });

    storage.close();
    signal.throwIfAborted();
  }

  private identity(signal: AbortSignal, online = true) {
    const ownerId = localVaultOwner(this.session, false);
    const view = this.document.defaultView;

    signal.throwIfAborted();

    if (!ownerId || !view) {
      throw new VaultError('unavailable');
    }

    if (online && !view.navigator.onLine) {
      throw new PinResetOffline();
    }

    return { ownerId, view };
  }
}
