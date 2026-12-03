import { DOCUMENT } from '@angular/common';
import { Service, inject, signal } from '@angular/core';

import { DatabaseHttp } from '../shared/db/http';

import { readExampleProfile } from './example-contracts';

@Service({ autoProvided: false })
export class ExampleVaultProfile {
  private readonly api = inject(DatabaseHttp);
  private readonly document = inject(DOCUMENT);

  private readonly value = signal<ReturnType<typeof readExampleProfile> | undefined>(undefined);

  private controller = new AbortController();

  readonly current = this.value.asReadonly();

  supports(backed: boolean): boolean {
    const profile = this.current();

    return Boolean(backed ? profile : profile?.hybridHarness);
  }

  hydrate() {
    const { signal: abortSignal } = this.controller;

    const request = this.api.vault('/policy', undefined, abortSignal).then((raw) => {
      abortSignal.throwIfAborted();
      const profile = this.parse(raw);

      this.value.set(profile);

      return profile;
    });

    // A workspace with verified local PIN custody can proceed while this request settles.
    void request.catch(() => undefined);

    return request;
  }

  reset(): void {
    this.controller.abort();
    this.controller = new AbortController();
    this.value.set(undefined);
  }

  load() {
    // The reference action exists only in the explicit synthetic API composition.
    return this.api
      .vault('/policy')
      .then(this.parse)
      .catch(() => undefined);
  }

  private readonly parse = (raw: unknown) => readExampleProfile(raw, this.document.defaultView?.location.origin);
}
