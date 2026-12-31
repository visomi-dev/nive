import { Service, computed, inject, signal } from '@angular/core';
import { Session } from '@nive/web-angular/auth/session/session';

@Service({ autoProvided: false })
export class MovementSaveNotice {
  private readonly session = inject(Session);

  private readonly failure = signal<{ version: number; writeStarted: boolean } | null>(null);

  readonly message = computed(() => {
    const failure = this.failure();

    if (failure?.version !== this.session.operationVersion()) {
      return '';
    }

    return failure.writeStarted
      ? $localize`:@@personalMovementSaveUnconfirmed:We couldn’t confirm that your movement was saved. Check your movements before adding it again.`
      : $localize`:@@personalMovementSaveInterrupted:Your movement wasn’t saved. Add it again in Personal.`;
  });

  track(): { beforeWrite: () => void; showFailure: () => void } {
    const version = this.session.operationVersion();
    let writeStarted = false;

    return {
      beforeWrite: () => {
        writeStarted = true;
      },
      showFailure: () => {
        if (this.session.operationVersion() === version) {
          this.failure.set({ version, writeStarted });
        }
      },
    };
  }

  dismiss(): void {
    this.failure.set(null);
  }
}
