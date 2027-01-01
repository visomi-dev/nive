import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { personalSpending } from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { SpendingCharts } from '../../../shared/spending-charts/spending-charts';
import { LedgerStore } from '../ledger-store';
import { ledgerCurrencyDisplay } from '../ledger-view';

@Component({
  selector: 'app-personal-charts',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SpendingCharts],
  template: `<app-spending-charts
    area="personal"
    [series]="series()"
    [currency-display]="currencyDisplay()"
    [can-add]="canAdd()"
  />`,
})
export class PersonalCharts {
  private readonly store = inject(LedgerStore);
  private readonly workspace = inject(VaultWorkspace);

  protected readonly currencyDisplay = computed(() => ledgerCurrencyDisplay(this.store.ledger()));
  protected readonly canAdd = computed(() => Boolean(this.workspace.canWriteObject()));
  protected readonly series = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? personalSpending(ledger) : new Map();
  });
}
