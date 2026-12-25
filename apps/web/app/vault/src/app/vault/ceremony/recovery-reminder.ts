import { DOCUMENT } from '@angular/common';
import {
  Component,
  ChangeDetectorRef,
  DestroyRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Button, Card, Field, Heading, PinInput, Text } from '@nive/web-angular/ui';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { emptyLedger } from '@nive/finance';
import type { WrappingContext } from '@visomi-stack/shared-db';

import { recoveryDeferralKey } from '../../db/deferred-recovery';
import { vaultPrivatePath } from '../../db/vault-contracts';
import { VaultWorkspace } from '../../db/vault-workspace';
import { LedgerStore } from '../../finance/personal/ledger-store';
import { watchVaultActivity } from '../../shared/vault/vault-auto-lock';
import { VaultSyncStatus } from '../../shared/vault/vault-sync-status';

import { VaultCeremony } from './vault-ceremony';

@Component({
  selector: 'app-recovery-reminder',
  imports: [Button, Card, Field, Heading, PinInput, Text, VaultCeremony, WelcomeArt],
  templateUrl: './recovery-reminder.html',
})
export class RecoveryReminder {
  private readonly store = inject(LedgerStore, { optional: true });
  private readonly document = inject(DOCUMENT);
  private readonly destroy = inject(DestroyRef);
  private readonly changeDetector = inject(ChangeDetectorRef);

  private readonly pinControl = viewChild(PinInput);

  private readonly reevaluate = signal(0);
  private readonly rendered = signal(false);
  private readonly enrollmentStarted = signal(false);

  private readonly view = this.document.defaultView;

  private pinActivity?: ReturnType<typeof watchVaultActivity>;

  protected readonly online = inject(VaultSyncStatus).networkOnline;
  protected readonly workspace = inject(VaultWorkspace);

  protected readonly confirmingPin = signal(false);
  protected readonly uncoveredHouseholds = signal<boolean | null>(null);
  protected readonly householdUnlock = signal<WrappingContext['method'] | null>(null);
  protected readonly householdPin = signal('');

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly afterExpense = input(false, { alias: 'after-expense' });

  protected readonly reminder = computed(() => {
    this.reevaluate();

    const target = this.workspace.target();

    if (!target || !this.workspace.vaultReady()) {
      return null;
    }

    const status = this.workspace.privateResource.recoveryReminder(target, this.store?.ledger() ?? emptyLedger());

    return status && (status.due || status.hasExpense || !this.afterExpense()) ? status : null;
  });

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly hasOtherPrimary = input(false, { alias: 'has-other-primary' });
  readonly compact = input(false);

  readonly backupPrimary = computed(
    () => this.online() && (this.reminder()?.due === true || this.confirmingPin() || this.householdUnlock() !== null),
  );

  protected readonly backupVariant = computed(() => {
    if (this.backupPrimary() || !this.hasOtherPrimary()) {
      return 'primary';
    }

    return this.compact() ? 'ghost' : 'secondary';
  });

  protected finishHouseholdUnlock?: (pin: string | null) => void;

  readonly handlingRecovery = computed(
    () =>
      this.confirmingPin() ||
      this.householdUnlock() !== null ||
      Boolean(this.workspace.privateResource.recovery.passphrase()) ||
      this.uncoveredHouseholds() !== null ||
      (this.enrollmentStarted() && Boolean(this.workspace.notice())),
  );
  readonly hasAttention = computed(() => this.handlingRecovery() || Boolean(this.reminder()));

  protected async enroll(event?: Event): Promise<void> {
    event?.preventDefault();

    if (!event && this.workspace.primaryPin()) {
      this.confirmingPin.set(true);
      this.pinActivity ??= watchVaultActivity(this.document, () => {
        this.clearPin();
        this.changeDetector.detectChanges();
      });

      return;
    }

    this.enrollmentStarted.set(true);

    try {
      await this.workspace.enrollPersonalAndHouseholds(
        (method, abortSignal) => this.requestHouseholdUnlock(method, abortSignal),
        (uncovered) => this.uncoveredHouseholds.set(uncovered),
      );
    } finally {
      this.clearPin();
    }
  }

  private requestHouseholdUnlock(method: WrappingContext['method'], abortSignal: AbortSignal): Promise<string | null> {
    if (abortSignal.aborted) {
      return Promise.resolve(null);
    }

    this.clearPin();
    this.householdUnlock.set(method);

    return new Promise((resolve) => {
      const cancel = () => this.finishHouseholdUnlock?.(null);
      const activity = watchVaultActivity(this.document, cancel);

      this.finishHouseholdUnlock = (pin) => {
        abortSignal.removeEventListener('abort', cancel);
        activity.stop();
        this.householdPin.set('');
        this.householdUnlock.set(null);
        this.finishHouseholdUnlock = undefined;
        resolve(pin);
      };

      abortSignal.addEventListener('abort', cancel, { once: true });
    });
  }

  private clearPin(): void {
    if (!this.pinActivity) {
      return;
    }

    this.pinActivity.stop();
    this.pinActivity = undefined;
    this.workspace.recoveryPin.set('');
    this.confirmingPin.set(false);
  }

  private readonly start = afterNextRender(() => {
    const refresh = () => this.reevaluate.update((value) => value + 1);

    const onStorage = (event: StorageEvent) => {
      const target = this.workspace.target();

      if (target && event.key === recoveryDeferralKey(vaultPrivatePath(target))) {
        this.workspace.privateResource.readCachedRecoveryReminder(target);
      }
    };

    this.view?.addEventListener('storage', onStorage);
    this.view?.addEventListener('focus', refresh);
    this.destroy.onDestroy(() => {
      this.finishHouseholdUnlock?.(null);
      this.clearPin();
      this.view?.removeEventListener('storage', onStorage);
      this.view?.removeEventListener('focus', refresh);
    });

    this.rendered.set(true);
  });

  private readonly verify = effect(() => {
    const target = this.workspace.target();
    const ready = this.workspace.vaultReady();
    const online = this.online();

    this.workspace.privateResource.membership();
    this.reevaluate();

    if (target && ready && this.rendered()) {
      untracked(() => void this.workspace.privateResource.checkRecoveryReminder(target, online).catch(() => undefined));
    }
  });

  private readonly focusPin = afterRenderEffect({
    write: () => {
      if (this.confirmingPin()) {
        this.pinControl()?.focus();
      }
    },
  });
}
