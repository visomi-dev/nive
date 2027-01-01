import { ChangeDetectionStrategy, Component, LOCALE_ID, computed, inject, input, linkedSignal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { compareSpending, shiftSpendingMonth, spendingMonthSeries, type SpendingSeries } from '@nive/finance';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Link, LinkButton, Select, Text } from '@nive/web-angular/ui';

import { LedgerDay } from '../../finance/personal/ledger-day';
import { LedgerDate, LedgerMoney, type LedgerCurrencyDisplay } from '../../finance/personal/ledger-view';
import { WorkspaceBackLink } from '../workspace-back-link';

import { extent, magnitude, spendingComparisonText } from './spending-presentation';

const windowSize = 6;
const groupLimit = 8;

@Component({
  selector: 'app-spending-charts',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Button,
    Heading,
    LedgerDate,
    LedgerMoney,
    Link,
    LinkButton,
    NavigationHeading,
    RouterLink,
    Select,
    Text,
    WorkspaceBackLink,
    WelcomeArt,
  ],
  templateUrl: './spending-charts.html',
  styleUrl: './spending-charts.css',
})
export class SpendingCharts {
  private readonly locale = inject(LOCALE_ID);
  private readonly today = inject(LedgerDay).today;

  readonly series = input.required<SpendingSeries>();
  protected readonly currencies = computed(() =>
    Array.from(this.series(), ([code, months]) => ({
      code,
      months: [...months]
        .filter(([, { days }]) => days.size > 0)
        .map(([month]) => month)
        .sort(),
    })).sort((left, right) => right.months.length - left.months.length || left.code.localeCompare(right.code)),
  );
  private readonly selectedCurrency = linkedSignal({
    source: this.currencies,
    computation: (currencies, previous) =>
      currencies.some(({ code }) => code === previous?.value) ? previous?.value : currencies[0]?.code,
  });

  protected readonly currentMonth = computed(() => this.today().slice(0, 7));
  protected readonly currency = computed(() => this.currencies().find(({ code }) => code === this.selectedCurrency()));
  private readonly earliestEnd = computed(() => {
    const first = this.currency()?.months[0];
    const current = this.currentMonth();
    const firstEnd = first ? shiftSpendingMonth(first, windowSize - 1) : current;

    return firstEnd < current ? firstEnd : current;
  });
  private readonly latestEnd = computed(() => {
    const current = this.currentMonth();
    const last = this.currency()?.months.at(-1);

    return last && last > current ? last : current;
  });

  private readonly longMonth = new Intl.DateTimeFormat(this.locale, { month: 'long', timeZone: 'UTC' });

  protected readonly windowEnd = linkedSignal({
    source: () => ({ currency: this.selectedCurrency(), month: this.currentMonth() }),
    computation: ({ month }) => month,
  });
  protected readonly selectedMonth = linkedSignal(this.windowEnd);

  protected readonly months = computed(() => {
    const code = this.currency()?.code;

    return code ? (this.series().get(code) ?? new Map()) : new Map();
  });
  protected readonly comparison = computed(() => compareSpending(this.months(), this.selectedMonth(), this.today()));
  private readonly previousMonthName = computed(() =>
    this.longMonth.format(new Date(`${this.comparison().previous}-01T00:00:00Z`)),
  );

  private readonly shortMonth = new Intl.DateTimeFormat(this.locale, { month: 'short', timeZone: 'UTC' });
  private readonly groupOrder = new Intl.Collator(this.locale);

  protected readonly showAll = linkedSignal({ source: this.selectedMonth, computation: () => false });

  protected readonly canPageEarlier = computed(() => this.windowEnd() > this.earliestEnd());
  protected readonly canPageLater = computed(() => this.windowEnd() < this.latestEnd());
  protected readonly columns = computed(() =>
    spendingMonthSeries(this.months(), this.windowEnd(), windowSize).map((column, index) => ({
      ...column,
      label: this.shortMonth.format(new Date(`${column.month}-01T00:00:00Z`)),
      year: index === 0 || column.month.endsWith('-01') ? column.month.slice(0, 4) : '',
    })),
  );
  protected readonly plotMax = computed(() => this.maximum(this.columns().map(({ total }) => total)));

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly currencyDisplay = input<LedgerCurrencyDisplay>('own', { alias: 'currency-display' });
  protected readonly comparisonText = computed(() => {
    const currency = this.currency()?.code;

    return currency
      ? spendingComparisonText(
          this.comparison(),
          this.previousMonthName(),
          currency,
          this.locale,
          this.currencyDisplay(),
        )
      : '';
  });
  protected readonly groupComparison = computed(() => {
    const { throughDay } = this.comparison();
    const month = this.previousMonthName();

    if (throughDay === undefined) {
      return $localize`:@@chartsGroupFullMonth:Change from ${month}:month:`;
    }

    return throughDay === 1
      ? $localize`:@@chartsGroupFirstDay:Change from ${month}:month: 1`
      : $localize`:@@chartsGroupThroughDay:Change from ${month}:month: 1 to ${throughDay}:day:`;
  });
  protected readonly groups = computed(() =>
    this.comparison().groups.sort((left, right) => {
      const presence = Number(right.present) - Number(left.present);

      if (presence) {
        return presence;
      }

      if (left.amount === right.amount) {
        return this.groupOrder.compare(left.name ?? '', right.name ?? '');
      }

      return left.amount < right.amount ? 1 : -1;
    }),
  );
  protected readonly groupMax = computed(() => this.maximum(this.groups().map(({ amount }) => amount)));
  protected readonly visibleGroups = computed(() =>
    this.showAll() ? this.groups() : this.groups().slice(0, groupLimit),
  );
  protected readonly moreGroups = computed(() => this.groups().length > groupLimit);

  protected readonly extent = extent;
  protected readonly zero = 0n;

  readonly area = input.required<'personal' | 'household'>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly canAdd = input.required<boolean>({ alias: 'can-add' });

  protected chooseCurrency(value: string): void {
    const option = this.currencies().find(({ code }) => code === value);

    if (!option) {
      return;
    }

    this.selectedCurrency.set(option.code);
    this.showAll.set(false);
  }

  protected page(direction: -1 | 1): void {
    const candidate = shiftSpendingMonth(this.windowEnd(), direction * windowSize);
    const earliest = this.earliestEnd();
    const latest = this.latestEnd();

    const afterStart = candidate < earliest ? earliest : candidate;

    this.windowEnd.set(afterStart > latest ? latest : afterStart);
  }

  private maximum(values: bigint[]): bigint {
    return values.reduce((max, value) => (magnitude(value) > max ? magnitude(value) : max), 0n);
  }
}
