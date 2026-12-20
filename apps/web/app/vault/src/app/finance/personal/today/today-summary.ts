import { ChangeDetectionStrategy, Component, inject, resource } from '@angular/core';
import { RouterLink } from '@angular/router';
import { dailySummary } from '@nive/finance';
import { Card, Heading, Link, Text } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { LedgerDay } from '../ledger-day';
import { LedgerStore } from '../ledger-store';
import { LedgerDate, LedgerMoney, movementName } from '../ledger-view';

@Component({
  selector: 'app-today-summary',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Card, Heading, Link, Text, RouterLink, LedgerDate, LedgerMoney],
  templateUrl: './today-summary.html',
})
export class TodaySummary {
  private readonly store = inject(LedgerStore);
  private readonly workspace = inject(VaultWorkspace);

  protected readonly today = inject(LedgerDay).today;

  protected readonly pendingBackup = this.workspace.privateResource.pending;
  protected readonly movementName = movementName;
  protected readonly summary = resource({
    params: () => {
      const ledger = this.store.ledger();

      return ledger ? { ledger, today: this.today() } : undefined;
    },
    loader: ({ params }) => dailySummary(params.ledger, params.today),
  });
}
