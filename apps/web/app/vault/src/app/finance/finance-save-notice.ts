import { DestroyRef, Service, computed, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';

type FinanceSpace = 'personal' | 'household';
type Failure = { version: number; space: FinanceSpace; writeStarted: boolean };

const visibleByDefault = () => true;

@Service({ autoProvided: false })
export class FinanceSaveNotice {
  private readonly session = inject(Session);

  private readonly failures = signal<readonly Failure[]>([]);

  readonly message = computed(() => {
    const version = this.session.operationVersion();
    const failure = this.failures().find((entry) => entry.version === version);

    if (!failure) {
      return '';
    }

    if (failure.space === 'household') {
      return failure.writeStarted
        ? $localize`:@@householdSaveUnconfirmed:We couldn’t confirm your change was saved. Check Household before trying again.`
        : $localize`:@@householdSaveInterrupted:Your change wasn’t saved. Try again in Household.`;
    }

    return failure.writeStarted
      ? $localize`:@@personalSaveUnconfirmed:We couldn’t confirm your change was saved. Check Personal before trying again.`
      : $localize`:@@personalSaveInterrupted:Your change wasn’t saved. Try again in Personal.`;
  });

  track(space: FinanceSpace, initiallyWriting: boolean) {
    const version = this.session.operationVersion();
    let writeStarted = initiallyWriting;

    return {
      beforeWrite: () => {
        writeStarted = true;
      },
      showFailure: () => {
        if (this.session.operationVersion() === version) {
          this.failures.update((entries) => [
            ...entries.filter((entry) => entry.version === version),
            { version, space, writeStarted },
          ]);
        }
      },
    };
  }

  dismiss(): void {
    const version = this.session.operationVersion();

    this.failures.update((entries) => entries.filter((entry) => entry.version === version).slice(1));
  }
}

export function injectFinanceSaveFeedback(space: FinanceSpace, visible = visibleByDefault) {
  const notice = inject(FinanceSaveNotice, { optional: true });
  const destroy = inject(DestroyRef);
  const route = inject(ActivatedRoute, { optional: true });
  const screen = () => route && [route.snapshot.url.join('/'), route.snapshot.fragment].join('#');

  return (editor = visibleByDefault, writeStarted = false) => {
    const origin = screen();
    const tracked = notice?.track(space, writeStarted);

    return {
      beforeWrite: tracked?.beforeWrite,
      reportFailure: (inline?: () => void): false => {
        if (!destroy.destroyed && origin === screen() && visible() && editor()) {
          inline?.();
        } else {
          tracked?.showFailure();
        }

        return false;
      },
    };
  };
}
