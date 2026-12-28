import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { RouterLink } from '@angular/router';
import { isSavingsDestination, listGoals } from '@nive/finance';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Field, Heading, Link, LinkButton, Select, Text } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { AccountSavings } from '../accounts/account-savings/account-savings';
import { LedgerChanges } from '../ledger-changes';
import { LedgerDay } from '../ledger-day';
import { LedgerStore } from '../ledger-store';
import { LedgerDate, LedgerMoney } from '../ledger-view';
import { WorkspaceBackLink } from '../../../shared/workspace-back-link';
import { topicRoute } from '../personal-route';
import { totalsByCurrency } from '../personal-summary';

@Component({
  selector: 'app-personal-goals',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ActionRow,
    WelcomeArt,
    WorkspaceBackLink,
    AccountSavings,
    Field,
    Heading,
    LedgerDate,
    LedgerMoney,
    Link,
    LinkButton,
    NavigationHeading,
    RouterLink,
    Select,
    Text,
  ],
  templateUrl: './goals.html',
})
export class Goals {
  private readonly store = inject(LedgerStore);
  private readonly changes = inject(LedgerChanges);
  private readonly workspace = inject(VaultWorkspace);
  private readonly today = inject(LedgerDay).today;

  private readonly route = topicRoute();

  protected readonly selected = signal('');

  protected readonly accounts = computed(
    () =>
      this.store.ledger()?.accounts.filter(({ archived, profile }) => !archived && isSavingsDestination(profile)) ?? [],
  );
  protected readonly target = computed(
    () =>
      this.accounts().find(({ id }) => id === this.selected()) ??
      (this.accounts().length === 1 ? this.accounts()[0] : undefined),
  );
  protected readonly goals = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? listGoals(ledger, this.today()) : [];
  });

  protected readonly id = this.route.id;
  protected readonly detail = computed(() => this.goals().find(({ id }) => id === this.id()));
  protected readonly canWrite = computed(() => Boolean(this.workspace.canWriteObject()) && !this.changes.busy());
  protected readonly totals = computed(() => totalsByCurrency(this.goals(), ({ progressMinor }) => progressMinor));
  protected readonly multipleCurrencies = computed(
    () => new Set(this.store.ledger()?.accounts.map(({ currency }) => currency)).size > 1,
  );
  protected readonly goalAccount = computed(() =>
    this.store.ledger()?.accounts.find(({ id }) => id === this.detail()?.accountId),
  );
}
