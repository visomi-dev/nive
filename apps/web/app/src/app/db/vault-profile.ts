import { DOCUMENT } from '@angular/common';
import { Service, inject, signal } from '@angular/core';

import { DatabaseHttp } from '../shared/db/http';
import { retryVaultRequest } from '../shared/db/vault-retry';

import { readVaultProfile } from './vault-contracts';

const rpIdKey = 'nive:vault-rp-id';

@Service({ autoProvided: false })
export class VaultProfile {
  private readonly api = inject(DatabaseHttp);
  private readonly document = inject(DOCUMENT);

  private readonly value = signal<ReturnType<typeof readVaultProfile> | undefined>(undefined);

  private controller = new AbortController();
  private reconnecting = false;

  readonly current = this.value.asReadonly();

  hydrate() {
    const { signal: abortSignal } = this.controller;

    const request = retryVaultRequest(() => this.api.vault('/policy', undefined, abortSignal), abortSignal).then(
      (raw) => {
        abortSignal.throwIfAborted();
        const profile = this.parse(raw);

        this.value.set(profile);

        try {
          this.document.defaultView?.localStorage.setItem(rpIdKey, profile.rpId);
        } catch {
          // Offline unlock can still use the current hostname as its RP ID.
        }

        return profile;
      },
    );

    // A workspace with verified local PIN custody can proceed while this request settles.
    void request.catch(() => {
      const view = this.document.defaultView;

      if (view && !view.navigator.onLine && !abortSignal.aborted) {
        view.addEventListener('online', this.retryHydrate, { once: true, signal: abortSignal });
      }
    });

    return request;
  }

  reset(): void {
    this.controller.abort();
    this.controller = new AbortController();
    this.reconnecting = false;
    this.value.set(undefined);
  }

  resumeBackup(offline: boolean, authorized: boolean, backup: () => void): void {
    if (offline) {
      this.reconnecting = true;

      return;
    }

    if (!this.reconnecting || !authorized) {
      return;
    }

    this.reconnecting = false;
    const policy = this.current() ? Promise.resolve() : this.hydrate();

    void policy.then(backup, () => undefined);
  }

  rpId(): string {
    const configured = this.current()?.rpId;

    if (configured) {
      return configured;
    }

    const view = this.document.defaultView;
    const hostname = view?.location.hostname ?? '';

    try {
      const retained = view?.localStorage.getItem(rpIdKey);

      if (retained && (retained === hostname || hostname.endsWith(`.${retained}`))) {
        return retained;
      }
    } catch {
      // The origin hostname is the default WebAuthn RP ID.
    }

    return hostname;
  }

  load() {
    return this.api
      .vault('/policy')
      .then(this.parse)
      .catch(() => undefined);
  }

  private readonly retryHydrate = () => {
    void this.hydrate();
  };

  private readonly parse = (raw: unknown) => readVaultProfile(raw, this.document.defaultView?.location.origin);
}
