import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { movementKind, movementReportKind, type Currency, type Ledger } from '@nive/finance';

import { LedgerDate, LedgerMoney, movementName, type LedgerCurrencyDisplay } from '../../ledger-view';

@Component({
  selector: 'a[app-movement-row]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LedgerDate, LedgerMoney],
  host: { class: 'workspace-entry-row ui-focus-ring' },
  template: `
    @let movement = entry().movement;
    <span class="min-w-0">
      <strong class="block">{{ movement.note || entry().category || name() }}</strong>

      <span class="workspace-entry-context block">
        @if (showDate()) {
          <time [attr.datetime]="movement.date">{{ movement.date | ledgerDate }}</time>
          ·
        }

        {{ account()?.name }}

        @if (forHousehold()) {
          ·
          <ng-container i18n="@@personalForHousehold">For the Household</ng-container>
        }

        @if (entry().voided) {
          ·
          <ng-container i18n="@@personalMovementVoided">Void</ng-container>
        }
      </span>
    </span>

    @if (account(); as source) {
      <span class="workspace-entry-value wrap-anywhere">
        {{ amount() | ledgerMoney: source.currency : currencyDisplay() : true }}
      </span>
    }
  `,
})
export class MovementRow {
  readonly entry = input.required<Ledger['movements'][number]>();
  private readonly kind = computed(() => movementKind(this.entry()));

  protected readonly name = computed(() => movementName(this.kind()));
  protected readonly forHousehold = computed(() => movementReportKind(this.entry()) === 'household-expense');
  protected readonly amount = computed(() => {
    const { amountMinor } = this.entry().movement;

    return this.kind() === 'expense' ? `-${amountMinor}` : amountMinor;
  });

  readonly account = input<{ name: string; currency: Currency }>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly currencyDisplay = input<LedgerCurrencyDisplay>('own', { alias: 'currency-display' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly showDate = input(false, { alias: 'show-date' });
}
