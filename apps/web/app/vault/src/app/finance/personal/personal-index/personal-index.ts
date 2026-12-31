import { ChangeDetectionStrategy, Component, LOCALE_ID, computed, inject, linkedSignal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { actionRowIcons, chartIconPath } from '@nive/web-angular/shared/action-row/action-row';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { Heading, Link, LinkButton, Text } from '@nive/web-angular/ui';
import {
  compareSpending,
  listMovements,
  movementReportKind,
  personalSpending,
  personalToPay,
  shiftSpendingMonth,
  type Currency,
  type SpendingSeries,
} from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { PeriodControl } from '../../../shared/period-control/period-control';
import { spendingComparisonText } from '../../../shared/spending-charts/spending-presentation';
import { ToPay, type ToPayGroup } from '../../../shared/to-pay/to-pay';
import { WorkspaceShortcut } from '../../../shared/workspace-shortcut/workspace-shortcut';
import { LedgerDay } from '../ledger-day';
import { LedgerStore } from '../ledger-store';
import { formatLedgerDate, ledgerCurrencyDisplay, LedgerMoney } from '../ledger-view';
import { MovementRow } from '../movements/movement-row/movement-row';
import { personalMonthChoices } from '../personal-period';
import { personalSummary } from '../personal-summary';

@Component({
  selector: 'app-personal-index',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Heading,
    LedgerMoney,
    Link,
    LinkButton,
    MovementRow,
    NavigationHeading,
    PeriodControl,
    RouterLink,
    Text,
    ToPay,
    WelcomeArt,
    WorkspaceShortcut,
  ],
  templateUrl: './personal-index.html',
})
export class PersonalIndex {
  private readonly ledger = inject(LedgerStore).ledger;
  private readonly workspace = inject(VaultWorkspace);
  private readonly today = inject(LedgerDay).today;
  private readonly locale = inject(LOCALE_ID);

  private readonly currentMonth = computed(() => this.today().slice(0, 7));
  private readonly series = computed<SpendingSeries>(() => {
    const ledger = this.ledger();

    return ledger ? personalSpending(ledger) : new Map();
  });

  private readonly longMonth = new Intl.DateTimeFormat(this.locale, { month: 'long', timeZone: 'UTC' });

  protected readonly month = linkedSignal(this.currentMonth);

  protected readonly canAdd = computed(() => Boolean(this.workspace.canWriteObject()));
  protected readonly accounts = computed(
    () => new Map(this.ledger()?.accounts.map((account) => [account.id, account])),
  );
  protected readonly display = computed(() => ledgerCurrencyDisplay(this.ledger()?.accounts ?? []));
  protected readonly balanceDisplay = computed(() =>
    ledgerCurrencyDisplay(this.ledger()?.accounts.filter(({ archived }) => !archived) ?? []),
  );
  protected readonly monthLabel = computed(() => formatLedgerDate(this.month(), this.locale, true));
  protected readonly months = computed(() => {
    const ledger = this.ledger();
    const choices = ledger ? personalMonthChoices(ledger, this.locale) : [];
    const current = this.currentMonth();

    return choices.some(({ value }) => value === current)
      ? choices
      : [...choices, { value: current, label: formatLedgerDate(current, this.locale, true), total: '' }].sort(
          (left, right) => right.value.localeCompare(left.value),
        );
  });
  protected readonly canGoEarlier = computed(() => this.month() > this.months().at(-1)!.value);
  protected readonly canGoLater = computed(() => this.month() < this.months()[0].value);
  protected readonly spent = computed(() => {
    const series = this.series();
    const month = this.month();
    const today = this.today();
    const previous = this.longMonth.format(new Date(`${shiftSpendingMonth(month, -1)}-01T00:00:00Z`));
    const rows = [...series]
      .map(([currency, months]) => {
        const comparison = compareSpending(months, month, today);
        const hasSpending = comparison.total !== 0n || comparison.previousTotal !== 0n;

        return {
          currency,
          minor: comparison.total.toString(),
          comparison: hasSpending
            ? spendingComparisonText(comparison, previous, currency, this.locale, this.display())
            : '',
        };
      })
      .filter(({ comparison }) => comparison);

    const defaultCurrency: Currency = this.ledger()?.accounts[0]?.currency ?? 'MXN';

    return rows.length ? rows : [{ currency: defaultCurrency, minor: '0', comparison: '' }];
  });
  protected readonly hasMovements = computed(() => Boolean(this.ledger()?.movements.length));
  protected readonly recent = computed(() => {
    const ledger = this.ledger();

    if (!ledger) {
      return [];
    }

    const month = this.month();

    return listMovements(ledger, { month })
      .reverse()
      .filter((entry) => entry.movement.date <= this.today() && movementReportKind(entry) !== 'household-expense')
      .sort((left, right) => right.movement.date.localeCompare(left.movement.date))
      .slice(0, 3);
  });
  protected readonly summary = computed(() => {
    const ledger = this.ledger();

    return ledger ? personalSummary(ledger, this.today()) : undefined;
  });
  protected readonly toPay = computed<ToPayGroup[]>(() => {
    const ledger = this.ledger();

    if (!ledger || this.month() !== this.currentMonth()) {
      return [];
    }

    const { current, next, shopping } = personalToPay(ledger, this.today());
    const groups: ToPayGroup[] = [current, next]
      .filter(({ items }) => items.length > 0)
      .map((group) => ({
        ...group,
        items: group.items.map((item) => ({
          ...item,
          id: item.accountId,
          path: '/personal/debts/detail',
          fragment: item.accountId,
        })),
      }));

    if (shopping.length) {
      groups.push({
        items: shopping.map((list) => ({ ...list, path: '/personal/shopping/detail', fragment: list.id })),
      });
    }

    return groups;
  });

  protected readonly shortcuts = [
    { path: 'accounts', label: $localize`:@@personalTopicAccounts:Accounts`, icon: actionRowIcons.account },
    {
      path: 'budget',
      label: $localize`:@@personalTopicBudget:Budget`,
      icon: 'M12 3a9 9 0 1 0 9 9A9 9 0 0 0 12 3Zm0 0v9l6 6M3 12h9',
    },
    {
      path: 'goals',
      label: $localize`:@@personalTopicGoals:Goals`,
      icon: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-5 0a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
    },
    { path: 'debts', label: $localize`:@@personalTopicDebts:Debts`, icon: 'M3 6h18v13H3zM3 10h18m-15 5h4' },
    { path: 'charts', label: $localize`:@@spendingCharts:Charts`, icon: chartIconPath },
    { path: 'shopping', label: $localize`:@@personalTopicShopping:Shopping`, icon: actionRowIcons.basket },
  ];

  protected stepMonth(direction: -1 | 1): void {
    this.month.update((month) => shiftSpendingMonth(month, direction));
  }
}
