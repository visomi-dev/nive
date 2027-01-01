import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { notItemizedMinor, type CategorizedExpenseItem, type Currency } from '@nive/finance';
import { Heading } from '@nive/web-angular/ui';

import { LedgerMoney, type LedgerCurrencyDisplay } from '../../finance/personal/ledger-view';

@Component({
  selector: 'app-expense-items-detail',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Heading, LedgerMoney],
  host: { class: 'block min-w-0' },
  template: `
    <section class="grid gap-2" [attr.aria-labelledby]="headingId()">
      <h2 appUI uiSize="sm" [id]="headingId()" i18n="@@householdPurchaseItems">Items</h2>

      <ul class="divide-y divide-current/15">
        @for (item of items(); track $index) {
          <li class="flex flex-wrap justify-between gap-x-3 py-2 wrap-anywhere">
            <span>
              {{ item.name }} · {{ item.quantity }}
              @if (item.unitPriceMinor !== undefined) {
                × {{ item.unitPriceMinor | ledgerMoney: currency() : currencyDisplay() : true }}
              }

              @if (item.category) {
                · {{ item.category }}
              }
            </span>

            <span class="tabular-nums">{{
              item.amountMinor | ledgerMoney: currency() : currencyDisplay() : true
            }}</span>
          </li>
        }

        @if (remaining(); as amount) {
          <li class="flex flex-wrap justify-between gap-x-3 py-2">
            <span i18n="@@expenseItemsRemainder">Not itemized</span>

            <span class="tabular-nums">{{ amount | ledgerMoney: currency() : currencyDisplay() : true }}</span>
          </li>
        }
      </ul>
    </section>
  `,
})
export class ExpenseItemsDetail {
  readonly items = input.required<readonly CategorizedExpenseItem[]>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly amountMinor = input.required<string>({ alias: 'amount-minor' });
  protected readonly remaining = computed(() => {
    const remainder = notItemizedMinor({ items: this.items(), amountMinor: this.amountMinor() });

    return remainder > 0n ? remainder.toString() : undefined;
  });

  readonly currency = input.required<Currency>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly currencyDisplay = input<LedgerCurrencyDisplay>('own', { alias: 'currency-display' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly headingId = input.required<string>({ alias: 'heading-id' });
}
