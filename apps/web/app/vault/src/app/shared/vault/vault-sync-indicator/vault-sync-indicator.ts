import { DatePipe } from '@angular/common';
import { Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { Alert, Button, Link } from '@nive/web-angular/ui';

import { ExampleVaultPairingNotices } from '../../../db/example-vault-pairing-notices';
import { vaultReviewParams } from '../../../db/vault-contracts';
import { VaultSyncStatus } from '../vault-sync-status';

@Component({
  selector: 'app-vault-sync-indicator',
  imports: [Alert, Button, DatePipe, Link, RouterLink],
  host: { class: 'contents' },
  templateUrl: './vault-sync-indicator.html',
  styleUrl: './vault-sync-indicator.css',
})
export class VaultSyncIndicator {
  private readonly session = inject(Session);
  private readonly pairings = inject(ExampleVaultPairingNotices);

  protected readonly sync = inject(VaultSyncStatus);

  private readonly automaticWait = computed(() => {
    const phase = this.sync.displayPhase();

    return phase === 'resuming' || phase === 'continuing';
  });

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly hidePairingNotices = input(false, { alias: 'hide-pairing-notices' });

  protected readonly requests = computed(() =>
    this.session.full() && !this.hidePairingNotices() ? this.pairings.pending() : [],
  );

  readonly household = input(false);
  protected readonly householdOffline = computed(() => this.household() && !this.sync.networkOnline());
  protected readonly sessionOffline = computed(() => !this.householdOffline() && this.session.status() === 'offline');

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly showSyncNotice = input(true, { alias: 'show-sync-notice' });

  protected readonly needsSyncAttention = computed(() => {
    const phase = this.sync.displayPhase();
    const attention = phase === 'retry' || phase === 'waiting' || phase === 'offline';

    return this.householdOffline() || this.automaticWait() || (this.showSyncNotice() && attention);
  });

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly bottomProgress = input(false, { alias: 'bottom-progress' });
  readonly notice = input('');

  protected readonly compactProgress = computed(() => {
    const backupPending = this.sync.displayPhase() === 'waiting' && this.showSyncNotice();

    return (
      this.bottomProgress() &&
      (backupPending || this.automaticWait()) &&
      !this.notice() &&
      !this.householdOffline() &&
      !this.sessionOffline() &&
      !this.requests().length
    );
  });

  protected readonly waitingForBackup = $localize`:@@vaultSyncWaiting:Waiting for backup`;
  protected readonly label = computed(() => {
    const notice = this.notice();

    if (notice) {
      return notice;
    }

    if (this.householdOffline()) {
      return $localize`:@@householdOnline:Connect to the internet to open your Household.`;
    }

    const phase = this.sync.displayPhase();
    const retryPending = phase === 'retry' && this.sync.hasPendingChanges();

    if (this.household() && (phase === 'waiting' || retryPending)) {
      return $localize`:@@householdPending:Waiting for the household backup.`;
    }

    switch (phase) {
      case 'continuing':
        return $localize`:@@vaultActionContinuing:We’ll continue in a moment.`;
      case 'resuming':
        return $localize`:@@vaultSyncResuming:Syncing will continue in a moment.`;
      case 'syncing':
        return $localize`:@@vaultSyncInProgress:Syncing your data…`;
      case 'synced':
        return $localize`:@@vaultSyncComplete:Your data is synced`;
      case 'retry':
        return $localize`:@@vaultSyncFailed:We couldn’t sync your data`;
      case 'waiting':
        return this.waitingForBackup;
      case 'offline':
        return $localize`:@@vaultSyncOffline:Your data is offline`;
      default:
        return '';
    }
  });

  protected readonly vaultReviewParams = vaultReviewParams;
}
