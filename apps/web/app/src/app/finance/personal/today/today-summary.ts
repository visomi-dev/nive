import { ChangeDetectionStrategy, Component, inject, resource } from '@angular/core';
import { RouterLink } from '@angular/router';
import { dailySummary } from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { Card, Heading, Link, Text } from '../../../ui';
import { LedgerStore } from '../ledger-store';
import { LedgerDate, LedgerMoney, localDate, movementName } from '../ledger-view';

@Component({
  selector: 'app-today-summary',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Card, Heading, Link, Text, RouterLink, LedgerDate, LedgerMoney],
  templateUrl: './today-summary.html',
})
export class TodaySummary {
  private readonly store = inject(LedgerStore);
  private readonly workspace = inject(VaultWorkspace);

  protected readonly pendingBackup = this.workspace.privateResource.pending;
  protected readonly movementName = movementName;
  protected readonly summary = resource({
    params: () => this.store.ledger() ?? undefined,
    loader: ({ params }) => dailySummary(params, localDate()),
  });
}
