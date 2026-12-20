import { DOCUMENT } from '@angular/common';
import { Component, afterNextRender, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  budgetPeriodContaining,
  budgetPeriodKind,
  budgetsForPeriod,
  debtPaymentsForPeriod,
  listDebts,
  listGoals,
} from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Card, Heading, LinkButton, Text } from '@nive/web-angular/ui';

import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';
import { LedgerDay } from '../finance/personal/ledger-day';
import { LedgerStore } from '../finance/personal/ledger-store';
import { debtPlanFragment, LedgerMoney } from '../finance/personal/ledger-view';
import { WelcomeEntry, welcomeEntryIssue } from '../onboarding/welcome-entry';
import { WelcomeArt } from '../onboarding/welcome/welcome-art/welcome-art';
import { readCheckpoint } from '../onboarding/welcome/welcome-checkpoint';

@Component({
  selector: 'app-home',
  imports: [Card, Heading, LedgerMoney, LinkButton, NavigationHeading, RouterLink, Text, WelcomeArt],
  providers: [...vaultWorkspaceProviders, LedgerStore, WelcomeEntry],
  templateUrl: './home.html',
  styleUrl: './home.css',
})
export class Home {
  private readonly router = inject(Router);
  private readonly entry = inject(WelcomeEntry);
  private readonly store = inject(LedgerStore);
  private readonly today = inject(LedgerDay).today;
  private readonly session = inject(Session);
  private readonly view = inject(DOCUMENT).defaultView;

  private readonly rendered = signal(false);

  private initialDetectionStarted = false;

  protected readonly resumeSetup = signal(false);

  protected readonly state = this.entry.state;
  protected readonly eligibleForSetup = computed(() => this.state() === 'new' || this.state() === 'empty');
  protected readonly vaultIssue = computed(() => welcomeEntryIssue(this.state()));
  protected readonly currentBudgets = computed(() => {
    const ledger = this.store.ledger();
    const today = this.today();

    return ledger
      ? budgetPeriodKind.options
          .flatMap((kind) => budgetsForPeriod(ledger, budgetPeriodContaining(kind, today), today))
          .filter(({ budget, archived }) => budget && !archived)
      : [];
  });
  protected readonly savingsGoals = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? listGoals(ledger, this.today()).filter(({ archived }) => !archived) : [];
  });
  protected readonly debts = computed(() => {
    const ledger = this.store.ledger();
    const today = this.today();

    if (!ledger) {
      return [];
    }

    const payments = debtPaymentsForPeriod(ledger, budgetPeriodContaining('monthly', today), today);

    return listDebts(ledger, today).map((debt) => ({
      ...debt,
      payment: payments.find(({ accountId, plannedMinor }) => accountId === debt.accountId && plannedMinor !== '0'),
    }));
  });

  protected readonly debtPlanFragment = debtPlanFragment;

  private canStartWelcome(): boolean {
    return (
      this.state() === 'empty' &&
      this.router.lastSuccessfulNavigation()?.extras.state?.['returningFromVaultSetup'] !== true
    );
  }

  private readonly initialize = afterNextRender(() => this.rendered.set(true));

  private readonly detectOnEntry = effect(() => {
    if (!this.rendered() || this.initialDetectionStarted || this.router.currentNavigation()) {
      return;
    }

    this.initialDetectionStarted = true;
    untracked(() => void this.entry.detect());
  });

  private readonly routeSetup = effect(() => {
    const state = this.state();
    const eligible = this.eligibleForSetup();
    const owner = this.session.user()?.id;

    if (state === 'checking' || !this.view || !owner || this.router.currentNavigation()) {
      return;
    }

    const checkpoint = readCheckpoint(this.view, owner);
    const eligibleCheckpoint = eligible || state === 'pending-setup' || state === 'locked';
    const canResumeExisting = state === 'existing' && checkpoint?.vaultCreated === true;

    this.resumeSetup.set(Boolean(checkpoint) && (eligibleCheckpoint || canResumeExisting));

    if (!checkpoint && this.canStartWelcome()) {
      untracked(() => void this.router.navigateByUrl('/welcome', { replaceUrl: true }));
    }
  });
}
