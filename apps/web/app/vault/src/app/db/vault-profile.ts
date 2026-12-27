import { DOCUMENT } from '@angular/common';
import { Service, inject, signal } from '@angular/core';
import { Session } from '@nive/web-angular/auth/session/session';
import { VaultError } from '@visomi-stack/shared-db';

import { DatabaseHttp } from '../shared/db/http';
import { retryVaultRequest } from '../shared/db/vault-retry';
import { vaultStorageKey } from '../shared/storage/local-data';

import { readVaultProfile } from './vault-contracts';

const rpIdKey = vaultStorageKey('nive:vault-rp-id');

type Profile = ReturnType<typeof readVaultProfile>;

const sessionProfiles = new WeakMap<AbortSignal, Profile>();

@Service({ autoProvided: false })
export class VaultProfile {
  private readonly api = inject(DatabaseHttp);
  private readonly document = inject(DOCUMENT);
  private readonly session = inject(Session);

  private readonly value = signal<Profile | undefined>(undefined);

  private controller = new AbortController();
  private pending?: { session: AbortSignal; request: Promise<Profile> };
  private reconnecting = false;

  readonly current = this.value.asReadonly();

  hydrate() {
    const { signal: abortSignal } = this.controller;
    const session = this.session.cancellation();

    const request = retryVaultRequest(() => this.read(abortSignal), abortSignal, this.api.waitForLimit).then(
      (profile) => {
        abortSignal.throwIfAborted();
        session.throwIfAborted();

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
    this.pending = undefined;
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

      if (retained && retained === hostname) {
        return retained;
      }
    } catch {
      // The origin hostname is the default WebAuthn RP ID.
    }

    return hostname;
  }

  load() {
    return this.read(this.controller.signal).catch(() => undefined);
  }

  private async read(abortSignal: AbortSignal): Promise<Profile> {
    const session = this.session.cancellation();

    abortSignal.throwIfAborted();

    if (session.aborted || !this.session.full()) {
      throw new VaultError('unavailable');
    }

    if (this.pending?.session === session) {
      return this.pending.request;
    }

    const cached = sessionProfiles.get(session);

    if (cached) {
      return cached;
    }

    const request = this.api.vault('/policy', undefined, abortSignal).then((raw) => {
      abortSignal.throwIfAborted();
      session.throwIfAborted();
      const profile = this.parse(raw);

      sessionProfiles.set(session, profile);

      return profile;
    });

    this.pending = { session, request };

    try {
      const profile = await request;

      return profile;
    } finally {
      if (this.pending?.request === request) {
        this.pending = undefined;
      }
    }
  }

  private readonly retryHydrate = () => {
    void this.hydrate();
  };

  private readonly parse = (raw: unknown) => readVaultProfile(raw, this.document.defaultView?.location.origin);
}
