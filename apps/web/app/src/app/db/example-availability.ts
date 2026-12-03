import { DestroyRef, Service, afterNextRender, computed, inject, signal } from '@angular/core';

import { Session } from '../auth/session/session';
import { DatabaseHttp } from '../shared/db/http';

@Service({ autoProvided: false })
export class ExampleAvailability {
  private readonly api = inject(DatabaseHttp);
  private readonly session = inject(Session);
  private readonly destroyRef = inject(DestroyRef);

  private readonly confirmed = signal<number | undefined>(undefined);

  readonly checked = signal(false);

  readonly enabled = computed(() => this.session.full() && this.confirmed() === this.session.operationVersion());

  private async verifyAvailability(): Promise<void> {
    const version = this.session.operationVersion();
    const abortSignal = this.session.cancellation();

    try {
      const raw = await this.api.cloud('/policy', undefined, abortSignal);
      const document = raw as {
        policy?: { product?: unknown };
      } | null;

      if (
        !abortSignal.aborted &&
        !this.destroyRef.destroyed &&
        document?.policy?.product === 'synthetic-cloud-example'
      ) {
        this.confirmed.set(version);
      }
    } catch {
      // An unavailable authenticated API leaves the examples disabled.
    } finally {
      if (!this.destroyRef.destroyed) {
        this.checked.set(true);
      }
    }
  }

  private readonly check = afterNextRender(() => {
    // Render hooks do not await the availability probe.
    void this.verifyAvailability();
  });
}
