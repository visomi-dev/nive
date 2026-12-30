import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { chartIconPath } from '@nive/web-angular/shared/action-row/action-row';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Heading } from '@nive/web-angular/ui';

import { LedgerDay } from '../ledger-day';
import { LedgerStore } from '../ledger-store';
import { LedgerMoney } from '../ledger-view';
import { personalSummary } from '../personal-summary';

@Component({
  selector: 'app-personal-index',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Heading, LedgerMoney, NavigationHeading, RouterLink],
  templateUrl: './personal-index.html',
})
export class PersonalIndex {
  private readonly store = inject(LedgerStore);
  private readonly today = inject(LedgerDay).today;

  protected readonly multipleCurrencies = computed(
    () =>
      new Set(
        this.store
          .ledger()
          ?.accounts.filter(({ archived }) => !archived)
          .map(({ currency }) => currency),
      ).size > 1,
  );
  protected readonly rows = computed(() => {
    const ledger = this.store.ledger();

    if (!ledger) {
      return [];
    }

    const summary = personalSummary(ledger, this.today());

    return [
      {
        path: 'movements',
        title: $localize`:@@personalMovements:Movements`,
        meaning: $localize`:@@personalIndexThisMonth:This month`,
        empty: $localize`:@@personalAddMovement:Add movement`,
        count: summary.movements,
        icon: 'M3 8h17l-4-4M21 16H4l4 4',
      },
      {
        path: 'accounts',
        title: $localize`:@@personalTopicAccounts:Accounts`,
        meaning: $localize`:@@personalIndexYouHave:You have`,
        empty: summary.missingBalances
          ? $localize`:@@personalAddWhatYouHave:Add what you have`
          : $localize`:@@personalAccountAdd:Add account`,
        amounts: summary.accounts,
        icon: 'M20 8V5L4 8v12h17V8H4m17 4h-6v4h6',
      },
      {
        path: 'budget',
        title: $localize`:@@personalTopicBudget:Budget`,
        meaning: $localize`:@@personalIndexBudgetLeft:Left for categories`,
        empty: $localize`:@@personalCreateBudget:Create budget`,
        amounts: summary.budgets,
        overspent: summary.budgets.some(({ minor }) => minor.startsWith('-')),
        icon: 'M12 3a9 9 0 1 0 9 9A9 9 0 0 0 12 3Zm0 0v9l6 6M3 12h9',
      },
      {
        path: 'goals',
        title: $localize`:@@personalTopicGoals:Goals`,
        meaning: $localize`:@@personalIndexSetAside:Set aside`,
        empty: $localize`:@@personalGoalAdd:Add goal`,
        amounts: summary.goals,
        icon: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-5 0a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
      },
      {
        path: 'debts',
        title: $localize`:@@personalTopicDebts:Debts`,
        meaning: $localize`:@@personalIndexOwed:Still to pay`,
        empty: $localize`:@@personalAddDebt:Add debt`,
        amounts: summary.debts,
        icon: 'M3 6h18v13H3zM3 10h18m-15 5h4',
      },
      {
        path: 'charts',
        title: $localize`:@@spendingCharts:Charts`,
        icon: chartIconPath,
      },
      {
        path: 'shopping',
        title: $localize`:@@personalTopicShopping:Shopping`,
        meaning: $localize`:@@personalIndexToBuy:To buy`,
        empty: $localize`:@@shoppingCreateList:Create list`,
        count: summary.shopping,
        icon: 'M3 10h18l-3 10H6zM7 10l5-7 5 7m-7 3v4m4-4v4',
      },
    ];
  });
}
