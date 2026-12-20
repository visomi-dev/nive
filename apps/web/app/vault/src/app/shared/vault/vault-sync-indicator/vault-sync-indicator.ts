import { Component, computed, inject } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Badge, Button } from '@nive/web-angular/ui';

import { VaultSyncStatus } from '../vault-sync-status';

@Component({
  selector: 'app-vault-sync-indicator',
  imports: [Badge, Button, DatePipe],
  host: {
    class:
      'inline-flex min-w-0 items-center justify-center gap-1 max-[375px]:w-11 max-sm:h-11 max-sm:shrink-0 min-[375px]:max-sm:w-17',
    '[class.absolute]': "sync.displayPhase() === 'idle'",
  },
  templateUrl: './vault-sync-indicator.html',
})
export class VaultSyncIndicator {
  protected readonly sync = inject(VaultSyncStatus);

  protected readonly tone = computed(() => {
    switch (this.sync.displayPhase()) {
      case 'retry':
        return 'warning';
      case 'synced':
        return 'success';
      default:
        return 'neutral';
    }
  });
  protected readonly label = computed(() => {
    switch (this.sync.displayPhase()) {
      case 'syncing':
        return $localize`:@@vaultSyncInProgress:Syncing your data…`;
      case 'synced':
        return $localize`:@@vaultSyncComplete:Your data is synced`;
      case 'retry':
        return $localize`:@@vaultSyncFailed:We couldn’t sync your data`;
      case 'waiting':
        return $localize`:@@vaultSyncWaiting:Waiting for backup`;
      case 'offline':
        return $localize`:@@vaultSyncOffline:Your data is offline`;
      default:
        return '';
    }
  });
}
