import { DOCUMENT } from '@angular/common';
import { Service, inject, signal } from '@angular/core';

import { DatabaseHttp } from '../shared/db/http';

import { readVaultProfile } from './vault-contracts';

@Service({ autoProvided: false })
export class VaultProfile {
  private readonly api = inject(DatabaseHttp);
  private readonly document = inject(DOCUMENT);

  private readonly value = signal<ReturnType<typeof readVaultProfile> | undefined>(undefined);

  private controller = new AbortController();

  readonly current = this.value.asReadonly();

  hydrate() {
    const { signal: abortSignal } = this.controller;

    const request = this.api.vault('/policy', undefined, abortSignal).then((raw) => {
      abortSignal.throwIfAborted();
      const profile = this.parse(raw);

      this.value.set(profile);

      return profile;
    });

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
    this.value.set(undefined);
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
