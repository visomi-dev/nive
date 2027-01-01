import { ChangeDetectionStrategy, Component, LOCALE_ID, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Button, Heading } from '@nive/web-angular/ui';
import type { BudgetPeriod, Currency } from '@nive/finance';

import {
  formatLedgerRange,
  ledgerDayFormatter,
  LedgerMoney,
  type LedgerCurrencyDisplay,
} from '../../finance/personal/ledger-view';

type ToPayRow = {
  id: string;
  name: string;
  date?: string;
  amountMinor?: string;
  currency: Currency;
  path: string;
  fragment: string;
};

export type ToPayGroup = {
  period?: BudgetPeriod;
  items: ToPayRow[];
  totals?: { currency: Currency; totalMinor: string }[];
  withoutAmount?: number;
};

const previewSize = 4;

@Component({
  selector: 'app-to-pay',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Heading, LedgerMoney, RouterLink],
  templateUrl: './to-pay.html',
  styleUrl: './to-pay.css',
})
export class ToPay {
  private readonly locale = inject(LOCALE_ID);

  private readonly dayMonth = ledgerDayFormatter(this.locale, 'short');

  protected readonly expanded = signal(false);

  readonly groups = input.required<ToPayGroup[]>();

  protected readonly canExpand = computed(
    () => this.groups().reduce((count, group) => count + group.items.length, 0) > previewSize,
  );
  protected readonly shownGroups = computed(() => {
    let remaining = this.expanded() ? Infinity : previewSize;

    return this.groups()
      .map((group) => {
        const items = group.items.slice(0, remaining);

        remaining -= items.length;

        return { ...group, items };
      })
      .filter(({ period, items }) => period !== undefined || items.length > 0);
  });

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly idPrefix = input.required<string>({ alias: 'id-prefix' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly currencyDisplay = input<LedgerCurrencyDisplay>('own', { alias: 'currency-display' });

  protected periodLabel({ start, end }: BudgetPeriod): string {
    return formatLedgerRange(start, end, this.locale, false);
  }

  protected dayLabel(date: string): string {
    return this.dayMonth.format(new Date(`${date}T00:00:00Z`));
  }
}
