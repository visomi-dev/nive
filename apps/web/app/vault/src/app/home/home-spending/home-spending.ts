import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  input,
  untracked,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';
import {
  compareSpending,
  personalSpending,
  spendingMonthSeries,
  type Currency,
  type Ledger,
  type SpendingSeries,
} from '@nive/finance';
import { householdSpending } from '@nive/household';
import { Heading, Link, LinkButton, Text } from '@nive/web-angular/ui';

import { householdVaultScope } from '../../db/vault-resource';
import { backgroundHousehold, VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { LedgerDate, LedgerMoney, movementName } from '../../finance/personal/ledger-view';
import { HouseholdStore } from '../../household/household-store';
import { VaultSession, vaultSelectionOwner } from '../../shared/vault/vault-session';
import { VaultSyncStatus } from '../../shared/vault/vault-sync-status';
import { extent, magnitude, spendingComparisonText } from '../../shared/spending-charts/spending-presentation';
import { recentExpenses } from '../home-summary';
import { upcomingExpenses, type UpcomingExpense } from '../upcoming-expenses';

const sources = {
  personal: $localize`:@@homePersonalSpending:Personal`,
  household: $localize`:@@homeHouseholdSpending:Household`,
};

@Component({
  selector: 'app-home-spending',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Heading, LedgerDate, LedgerMoney, Link, LinkButton, NgTemplateOutlet, RouterLink, Text],
  providers: [
    ...vaultWorkspaceProviders('household'),
    HouseholdStore,
    VaultSession,
    VaultSyncStatus,
    { provide: vaultSelectionOwner, useFactory: () => inject(VaultSession, { skipSelf: true }) },
    { provide: householdVaultScope, useValue: true },
    { provide: backgroundHousehold, useValue: true },
  ],
  templateUrl: './home-spending.html',
  styleUrl: './home-spending.css',
})
export class HomeSpending {
  private readonly workspace = inject(VaultWorkspace);
  private readonly store = inject(HouseholdStore);
  private readonly locale = inject(LOCALE_ID);

  readonly today = input.required<string>();
  private readonly month = computed(() => this.today().slice(0, 7));

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly hasHousehold = input.required<boolean>({ alias: 'has-household' });
  private readonly household = computed(() => (this.hasHousehold() ? this.store.ledger() : null));

  readonly ledger = input.required<Ledger>();
  private readonly personalSeries = computed(() => personalSpending(this.ledger()));
  private readonly householdSeries = computed(() => {
    const ledger = this.household();

    return ledger ? householdSpending(ledger) : new Map();
  });

  private readonly longMonth = new Intl.DateTimeFormat(this.locale, { month: 'long', timeZone: 'UTC' });
  private readonly shortMonth = new Intl.DateTimeFormat(this.locale, { month: 'short', timeZone: 'UTC' });

  private discoveryStarted = false;
  private unlockAttempted = false;

  protected readonly monthName = computed(() => this.longMonth.format(this.monthDate(this.month())));

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly signupCurrency = input.required<Currency | undefined>({ alias: 'signup-currency' });

  protected readonly mainCurrency = computed(() => {
    const active = [
      ...new Set(
        this.ledger()
          .accounts.filter(({ archived }) => !archived)
          .map(({ currency }) => currency),
      ),
    ];

    return (
      this.signupCurrency() ??
      (active.includes('MXN') ? 'MXN' : (active[0] ?? this.personalSeries().keys().next().value ?? 'MXN'))
    );
  });
  protected readonly personalFigures = computed(() => {
    const main = this.mainCurrency();
    const currencies = [...this.personalSeries().keys()].filter((currency) => currency !== main).sort();

    return [main, ...currencies].map((currency) => this.figure(this.personalSeries(), currency));
  });
  protected readonly householdFigure = computed(() => {
    const ledger = this.household();

    return ledger ? this.figure(this.householdSeries(), ledger.currency) : null;
  });
  protected readonly useCurrencyCodes = computed(() => {
    const household = this.household();

    return this.personalFigures().length > 1 || (household !== null && household.currency !== this.mainCurrency());
  });
  protected readonly plotHousehold = computed(() => this.household()?.currency === this.mainCurrency());
  protected readonly columns = computed(() => {
    const code = this.mainCurrency();
    const current = this.month();
    const personal = spendingMonthSeries(this.personalSeries().get(code) ?? new Map(), current, 6);
    const household = this.plotHousehold()
      ? spendingMonthSeries(this.householdSeries().get(code) ?? new Map(), current, 6)
      : [];

    return personal.map(({ month, total }, index) => ({
      month,
      label: this.shortMonth.format(this.monthDate(month)),
      personal: total,
      household: household[index]?.total ?? 0n,
    }));
  });
  protected readonly plotMax = computed(() =>
    this.columns()
      .flatMap(({ personal, household }) => [personal, household])
      .reduce((max, value) => (magnitude(value) > max ? magnitude(value) : max), 0n),
  );
  protected readonly upcoming = computed(() => upcomingExpenses(this.ledger(), this.household(), this.today()));

  protected readonly expenseName = movementName('expense');
  protected readonly recent = computed(() => {
    const today = this.today();
    const household = this.household();
    const personal = recentExpenses(this.ledger(), today).map(({ id, movement, category, account }) => ({
      id,
      source: 'personal' as const,
      date: movement.date,
      name: movement.note || (category ?? this.expenseName),
      currency: account.currency,
      amountMinor: movement.amountMinor,
    }));
    const shared =
      household?.expenses
        .filter(({ date, voided }) => !voided && date <= today)
        .reverse()
        .map(({ id, date, description, amountMinor }) => ({
          id,
          date,
          amountMinor,
          source: 'household' as const,
          name: description,
          currency: household.currency,
        })) ?? [];

    return [...personal, ...shared].sort((left, right) => right.date.localeCompare(left.date)).slice(0, 3);
  });

  protected readonly sourceName = sources;
  protected readonly extent = extent;

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly personalOnScreen = input.required<boolean>({ alias: 'personal-on-screen' });

  protected datePart(date: string): string {
    return this.shortMonth.format(this.monthDate(date.slice(0, 7)));
  }

  protected kindLabel({ kind, amountMinor }: UpcomingExpense): string {
    switch (kind) {
      case 'recurring':
        return $localize`:@@homeMonthlyExpense:Every month`;
      case 'purchase':
        return amountMinor === undefined
          ? $localize`:@@homePlannedPurchase:Planned`
          : $localize`:@@homeEstimatedPurchase:Estimated`;
      case 'plan':
        return $localize`:@@homePlanPayment:Plan payment`;
      case 'minimum':
        return $localize`:@@homeMinimumPayment:Minimum payment`;
      case 'payment':
        return $localize`:@@homeDebtPayment:Payment`;
      case 'saved':
        return $localize`:@@homeSavedExpense:Recorded`;
    }
  }

  protected showCode(currency: Currency): boolean {
    return this.useCurrencyCodes() || currency !== this.mainCurrency();
  }

  private monthDate(month: string): Date {
    return new Date(`${month}-01T00:00:00Z`);
  }

  private figure(series: SpendingSeries, currency: Currency) {
    const comparison = compareSpending(series.get(currency) ?? new Map(), this.month(), this.today());

    return {
      currency,
      total: comparison.total.toString(),
      text: spendingComparisonText(
        comparison,
        this.longMonth.format(this.monthDate(comparison.previous)),
        currency,
        this.locale,
      ),
    };
  }

  private readonly openHousehold = afterRenderEffect(() => {
    if (!this.hasHousehold() || !this.personalOnScreen()) {
      return;
    }

    const busy = this.workspace.busy();
    const loaded = this.workspace.bindingLoaded();
    const ready = this.workspace.vaultReady();

    if (!this.discoveryStarted) {
      this.discoveryStarted = true;
      untracked(() => void this.workspace.detectHousehold());

      return;
    }

    if (this.unlockAttempted || busy || !loaded || ready) {
      return;
    }

    const pin = this.workspace.canUseWaitingPin();
    const passkey = !pin && this.workspace.canUseCombinedPasskey();

    if (!(pin || passkey)) {
      return;
    }

    this.unlockAttempted = true;
    untracked(
      () => void (pin ? this.workspace.unlockWaitingPin() : this.workspace.unlock(false, true, undefined, true)),
    );
  });
}
