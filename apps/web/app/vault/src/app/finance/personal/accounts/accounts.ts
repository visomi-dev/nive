import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  input,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { FormField, form, maxLength, required, type SchemaFn } from '@angular/forms/signals';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  accountBalances,
  accountInput,
  budgetPeriodContaining,
  closingBalances,
  currency,
  isSavingsDestination,
  formatMoney,
  ledgerAccount,
  ledgerLabel,
  movementBalances,
  parseMoney,
  type AccountProfile,
  type Currency,
  type FinanceOperation,
  type Ledger,
} from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';
import { Button, Field, Heading, Input, Link, LinkButton, Select, Text } from '@nive/web-angular/ui';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { MoreOptions } from '@nive/web-angular/shared/more-options/more-options';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Navigation } from '@nive/web-angular/shared/navigation';

import { injectFinanceSaveFeedback } from '../../finance-save-notice';
import { VaultWorkspace } from '../../../db/vault-workspace';
import { type CommitLedgerChange, LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerConfirmation } from '../ledger-confirmation';
import { WorkspaceBackLink } from '../../../shared/workspace-back-link';
import { topicRoute } from '../personal-route';
import { PersonalState } from '../personal-state';
import { personalAccountBalances, totalsByCurrency } from '../personal-summary';
import { LedgerDay } from '../ledger-day';
import { LedgerStore } from '../ledger-store';
import {
  debtPlanFragment,
  LedgerDate,
  LedgerMoney,
  formatLedgerDate,
  formatLedgerMoney,
  ledgerCurrencyDisplay,
} from '../ledger-view';

import { AccountDebtPlan } from './account-debt-plan';
import { AccountProfileFields, accountType, accountTypeLabel, ratePercent } from './account-profile-fields';
import { AccountSavings } from './account-savings/account-savings';
import { DebtReminder } from './debt-reminder/debt-reminder';

type AccountBalance = ReturnType<typeof accountBalances>[number];
const savingsProfile = { kind: 'savings' } as const;

export function accountOpeningMinor(value: string, code: Currency, debt: boolean): string {
  const minor = parseMoney(value.trim() || '0', code);

  return debt && BigInt(minor) > 0n ? `-${minor}` : minor;
}

type AccountDraft = { name: string; currency: Currency; opening: string };

const accountForm: SchemaFn<AccountDraft> = (path) => {
  required(path.name);
  maxLength(path.name, 80);
  maxLength(path.opening, 23);
};

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  selector: 'app-personal-accounts',
  imports: [
    NgTemplateOutlet,
    ActionRow,
    MoreOptions,
    WelcomeArt,
    WorkspaceBackLink,
    NavigationHeading,
    AccountDebtPlan,
    AccountProfileFields,
    AccountSavings,
    DebtReminder,
    Button,
    Link,
    LedgerDate,
    Field,
    FormField,
    Heading,
    Input,
    LedgerConfirmation,
    LedgerMoney,
    LinkButton,
    RouterLink,
    Select,
    Text,
  ],
  templateUrl: './accounts.html',
})
export class Accounts {
  private readonly store = inject(LedgerStore);
  private readonly changes = inject(LedgerChanges);
  private readonly workspace = inject(VaultWorkspace);
  private readonly locale = inject(LOCALE_ID);
  private readonly state = inject(PersonalState, { optional: true });
  private readonly router = inject(Router);
  private readonly today = inject(LedgerDay).today;
  private readonly navigation = inject(Navigation);

  private readonly confirmation = viewChild.required(LedgerConfirmation);
  private readonly editProfileFields = viewChild<AccountProfileFields>('editProfile');

  private readonly focus = signal<string | null>(null);
  private readonly draft = signal<AccountDraft>({ name: '', currency: 'MXN', opening: '' });

  private readonly saveFeedback = injectFinanceSaveFeedback('personal', () => Boolean(this.store.ledger()));
  private readonly rows = viewChildren<ElementRef<HTMLElement>>('row');
  private readonly accountName = viewChild.required<ElementRef<HTMLInputElement>>('accountName');
  private readonly renameInput = viewChild<ElementRef<HTMLInputElement>>('renameInput');
  private readonly balanceInput = viewChild<ElementRef<HTMLInputElement>>('balanceInput');

  protected readonly debts = inject(ActivatedRoute).snapshot.data['debts'] === true;

  protected readonly createProfileFields = viewChild.required<AccountProfileFields>('createProfile');

  protected readonly editingBalance = signal<{ id: string; value: string } | null>(null);
  protected readonly balanceError = signal('');
  protected readonly renaming = signal<AccountBalance | null>(null);
  protected readonly editingProfile = signal<AccountBalance | null>(null);
  protected readonly nameError = signal('');
  protected readonly amountError = signal('');
  protected readonly renameError = signal('');
  protected readonly saveError = signal('');
  protected readonly saved = signal<'added' | 'updated' | null>(null);

  protected readonly fields = form(this.draft, accountForm);

  protected readonly route = topicRoute();
  protected readonly fromGoal = computed(() => this.route.action() === 'savings');
  protected readonly id = computed(() => {
    const id = this.route.id();

    return this.debts && id?.startsWith('debt-plan-') ? id.slice('debt-plan-'.length) : id;
  });

  readonly month = input('');

  protected readonly monthInView = computed(() => this.state?.month() ?? this.month());

  readonly fragment = input<string | null>(null);

  protected readonly fragmentInView = computed(() => this.fragment() ?? this.navigation.fragmentFocus().fragment);
  protected readonly savingsDate = computed(() => {
    const month = this.monthInView();

    return month ? budgetPeriodContaining('monthly', `${month}-01`).end : undefined;
  });
  protected readonly balances = computed(() => {
    const ledger = this.store.ledger();
    const month = this.monthInView();

    if (!ledger) {
      return [];
    }

    if (this.route.routed) {
      return personalAccountBalances(ledger, this.savingsDate() ?? this.today());
    }

    return closingBalances(ledger, month || undefined).map((account) => ({ ...account, withoutBalance: false }));
  });
  protected readonly records = computed(() => {
    const balances = this.balances();

    return this.debts ? balances.filter(({ profile }) => profile?.kind === 'debt') : balances;
  });
  protected readonly currencyDisplay = computed(() => ledgerCurrencyDisplay(this.store.ledger()?.accounts ?? []));
  protected readonly detail = computed(() => this.records().find(({ id }) => id === this.id()));
  protected readonly totals = computed(() =>
    totalsByCurrency(
      this.records().filter(({ archived, withoutBalance }) => !archived && !withoutBalance),
      (account) => (this.debts ? (this.recordedOwed(account) ?? '0') : account.balanceMinor),
    ),
  );
  protected readonly missingBalances = computed(() =>
    this.records().filter(({ archived, withoutBalance }) => !archived && withoutBalance),
  );
  protected readonly missingNames = computed(() =>
    new Intl.ListFormat(this.locale).format(this.missingBalances().map(({ name }) => name)),
  );
  protected readonly subtractsDebt = computed(() =>
    this.records().some((account) => !account.archived && this.recordedOwed(account) !== null),
  );
  protected readonly breakdown = computed(() => {
    const ledger = this.store.ledger();

    return ledger
      ? movementBalances(ledger, { ...this.state?.selection(), month: this.monthInView() || undefined })
      : [];
  });
  protected readonly editing = computed(() =>
    Boolean(this.renaming() ?? this.editingProfile() ?? this.editingBalance()),
  );
  protected readonly canWrite = computed(() => Boolean(this.workspace.canWriteObject()) && !this.changes.busy());

  protected readonly savingsProfile = savingsProfile;
  protected readonly topic = this.debts ? '/personal/debts' : '/personal/accounts';
  protected readonly backToGoal = $localize`:@@personalBackAddGoal:Back to Add goal`;
  protected readonly backToTopic = this.debts
    ? $localize`:@@personalBackDebts:Back to Debts`
    : $localize`:@@personalBackAccounts:Back to Accounts`;
  protected readonly isSavingsDestination = isSavingsDestination;
  protected readonly debtPlanFragment = debtPlanFragment;
  protected readonly openingLabel = $localize`:@@personalAccountOpening:Opening amount`;
  protected readonly debtOpeningLabel = $localize`:@@personalDebtAmount:How much do you owe?`;
  protected readonly currencies = currency.options;
  protected readonly addAccountLabel = $localize`:@@personalAccountAdd:Add account`;
  protected readonly saving = this.changes.busy;

  readonly embedded = input(false);

  protected async createAccount(event: Event): Promise<void> {
    event.preventDefault();

    if (!this.canWrite()) {
      return;
    }

    this.saved.set(null);
    this.saveError.set('');

    const draft = this.draft();
    const name = ledgerLabel.safeParse(draft.name);
    const code = draft.currency;
    let openingMinor: string | undefined;

    this.nameError.set(name.success ? '' : this.invalidName());
    this.amountError.set('');

    try {
      openingMinor = accountOpeningMinor(draft.opening, code, this.createProfileFields().debt());
    } catch {
      this.amountError.set($localize`:@@personalOpeningInvalid:Enter a valid opening balance in this currency.`);
    }

    if (!name.success || openingMinor === undefined) {
      return;
    }

    const profile = this.createProfileFields().readProfile();

    if (profile === undefined) {
      return;
    }

    const account = accountInput.parse({ name: name.data, currency: code, openingMinor, ...(profile && { profile }) });
    const reference = await this.save({ kind: 'add_account', account });

    if (!reference) {
      return;
    }

    if (this.fromGoal()) {
      await this.router.navigate(['/personal/goals/add'], { queryParamsHandling: 'preserve' });

      return;
    }

    this.fields().reset({ ...draft, name: '', opening: '' });
    this.createProfileFields().reset();

    this.saved.set('added');
  }

  protected startBalance(account: AccountBalance): void {
    const ledger = this.store.ledger();
    const current = ledger && personalAccountBalances(ledger, this.today()).find(({ id }) => id === account.id);

    if (!current) {
      return;
    }

    this.balanceError.set('');
    this.saveError.set('');
    this.saved.set(null);
    this.editingBalance.set({
      id: account.id,
      value: current.withoutBalance ? '' : formatMoney(current.balanceMinor, current.currency),
    });
  }

  protected cancelBalance(id: string): void {
    this.editingBalance.set(null);
    this.focus.set(id);
  }

  protected async saveBalance(event: Event, value: string, account: AccountBalance): Promise<void> {
    event.preventDefault();

    if (!this.canWrite()) {
      return;
    }

    this.balanceError.set('');
    this.saveError.set('');

    let minor: string;

    try {
      minor = parseMoney(value.trim(), account.currency);
    } catch {
      this.balanceError.set($localize`:@@personalBalanceInvalid:Enter a valid balance in this currency.`);

      return;
    }

    const feedback = this.saveFeedback();

    try {
      await this.changes.setBalance(account.id, minor, this.today(), feedback.beforeWrite);

      this.saved.set('updated');
      this.cancelBalance(account.id);
    } catch (error) {
      feedback.reportFailure(() => this.saveError.set(ledgerChangeError(error)));
    }
  }

  protected startRename(account: AccountBalance): void {
    this.renameError.set('');
    this.saveError.set('');
    this.renaming.set(account);
  }

  protected cancelRename(id: string): void {
    this.renaming.set(null);
    this.focus.set(id);
  }

  protected async rename(event: Event, formElement: HTMLFormElement, id: string): Promise<void> {
    event.preventDefault();
    this.saveError.set('');

    const name = ledgerLabel.safeParse(new FormData(formElement).get('name'));

    if (!name.success) {
      this.renameError.set(this.invalidName());

      return;
    }

    const result = await this.save({ kind: 'rename_account', accountId: id, name: name.data });

    if (result) {
      this.cancelRename(id);
    }
  }

  protected async archive(account: AccountBalance): Promise<void> {
    const reference = await this.save({ kind: 'archive_account', accountId: account.id });

    if (reference) {
      this.focus.set(account.id);
    }
  }

  protected startProfileEdit(account: AccountBalance): void {
    this.saveError.set('');
    this.saved.set(null);
    this.editingProfile.set(account);
  }

  protected cancelProfileEdit(id: string): void {
    this.editingProfile.set(null);
    this.focus.set(id);
  }

  protected async updateProfile(event: Event, account: AccountBalance): Promise<void> {
    event.preventDefault();

    if (!this.canWrite()) {
      return;
    }

    this.saveError.set('');

    const profile = this.editProfileFields()?.readProfile();

    if (profile === undefined) {
      return;
    }

    const result = await this.save({ kind: 'set_account_profile', accountId: account.id, profile });

    if (result) {
      this.cancelProfileEdit(account.id);
    }
  }

  protected profileLabel(account: AccountBalance): string {
    return accountTypeLabel(accountType(account.profile));
  }

  protected profileEditLabel(name: string): string {
    return $localize`:@@personalProfileEditLabel:Edit account type for ${name}:account:`;
  }

  protected recordedOwed(account: AccountBalance): string | null {
    return account.profile?.kind === 'debt' && account.balanceMinor.startsWith('-')
      ? account.balanceMinor.slice(1)
      : null;
  }

  protected renameLabel(name: string): string {
    return $localize`:@@personalRenameLabel:Rename ${name}:account:`;
  }

  protected archiveLabel(name: string): string {
    return $localize`:@@personalArchiveLabel:Archive ${name}:account:`;
  }

  private invalidName(): string {
    return $localize`:@@personalNameInvalid:Enter an account name.`;
  }

  private async save(operation: FinanceOperation) {
    if (!this.canWrite()) {
      return null;
    }

    this.saveError.set('');
    this.saved.set(null);

    const feedback = this.saveFeedback();

    try {
      const result = await this.changes.save(
        operation,
        (ledger, updated, commit) => {
          if (operation.kind === 'set_account_profile') {
            const current = ledgerAccount(ledger, operation.accountId);

            if (JSON.stringify(current.profile) !== JSON.stringify(this.editingProfile()?.profile)) {
              throw new VaultError('revision-conflict');
            }

            return this.reviewProfile(updated, operation.accountId, commit, ledger);
          }

          if (operation.kind === 'add_account' && operation.account.profile) {
            return this.reviewProfile(updated, updated.accounts.at(-1)!.id, commit);
          }

          if (operation.kind !== 'archive_account') {
            return Promise.resolve(null);
          }

          const account = accountBalances(ledger).find(({ id }) => id === operation.accountId)!;
          const balance = formatLedgerMoney(
            account.balanceMinor,
            account.currency,
            this.locale,
            ledgerCurrencyDisplay(ledger.accounts),
            true,
          );

          return this.confirmation().request(
            {
              title: $localize`:@@personalArchiveTitle:Archive account?`,
              description: $localize`:@@personalArchiveDescription:The account and its balance stay visible. You can’t use it for new movements.`,
              lines: [$localize`:@@personalArchiveSummary:${account.name}:account: · ${balance}:balance:`],
              destructive: true,
              action: $localize`:@@personalArchiveAction:Archive account`,
            },
            commit,
          );
        },
        feedback.beforeWrite,
      );

      if (result && operation.kind !== 'add_account') {
        this.saved.set('updated');
      }

      return result ?? null;
    } catch (error) {
      feedback.reportFailure(() => this.saveError.set(ledgerChangeError(error)));

      return null;
    }
  }

  private reviewProfile(updated: Ledger, id: string, commit: CommitLedgerChange, before?: Ledger) {
    const account = accountBalances(updated).find((entry) => entry.id === id)!;
    const display = ledgerCurrencyDisplay(updated.accounts);
    const money = (minor: string) => formatLedgerMoney(minor, account.currency, this.locale, display, true);
    const type = this.profileLabel(account);
    const balance = money(account.balanceMinor);
    const lines = [
      $localize`:@@personalProfileReviewAccount:${account.name}:account: · ${type}:type: · ${balance}:balance:`,
    ];
    const profile = account.profile;
    const previous = before && ledgerAccount(before, id).profile;

    if (
      previous?.kind === 'debt' &&
      previous.subtype === 'credit_card' &&
      previous.installments?.length &&
      (profile?.kind !== 'debt' || profile.subtype !== 'credit_card')
    ) {
      lines.push($localize`:@@personalProfileRemoveSchedules:This change removes the saved installment schedules.`);
    }

    if (profile?.kind === 'debt') {
      lines.push(...this.describeDebt(profile, account.currency, display));
    }

    return this.confirmation().request(
      {
        title: before
          ? $localize`:@@personalProfileReviewTitle:Save these account details?`
          : $localize`:@@personalProfileAddTitle:Add this account?`,
        description: before ? $localize`:@@personalProfileReviewHelp:Your balance stays the same.` : undefined,
        lines,
        action: before ? $localize`:@@personalProfileSave:Save account type` : this.addAccountLabel,
      },
      commit,
    );
  }

  private describeDebt(
    profile: Extract<AccountProfile, { kind: 'debt' }>,
    code: Currency,
    display: 'code' | 'own',
  ): string[] {
    const money = (minor: string) => formatLedgerMoney(minor, code, this.locale, display, true);
    const rate = ratePercent(profile.annualRateBps);
    const lines = [
      $localize`:@@personalProfileReviewRate:Annual rate for estimates ${rate}:rate:% · Payment day ${profile.paymentDay}:day:`,
    ];

    if (profile.subtype === 'fixed_loan') {
      const payment = money(profile.fixedPaymentMinor);

      lines.push($localize`:@@personalProfileReviewFixed:Fixed monthly payment ${payment}:payment:`);

      if (profile.termMonths !== undefined) {
        lines.push($localize`:@@personalProfileReviewTerm:Loan term in months ${profile.termMonths}:months:`);
      }

      return lines;
    }

    const payment = money(profile.minimumPaymentMinor);

    lines.push(
      $localize`:@@personalProfileReviewMinimum:Minimum monthly payment ${payment}:payment: · Statement cut day ${profile.statementCutDay}:day:`,
    );

    for (const entry of profile.installments ?? []) {
      const total = money(entry.totalMinor);
      const installment = money(entry.installmentMinor);
      const month = formatLedgerDate(entry.firstDueMonth, this.locale, true);

      lines.push(
        $localize`:@@personalProfileReviewInstallment:Purchase ${total}:total: · ${entry.months}:months: months · ${installment}:amount: per installment · First due ${month}:date:`,
      );
    }

    return lines;
  }

  private readonly focusAfterAdd = afterRenderEffect({
    write: () => {
      if (this.saved() === 'added') {
        this.accountName().nativeElement.focus();
      }
    },
  });

  private readonly focusControl = afterRenderEffect({
    write: () => {
      const id = this.focus();

      if (id) {
        this.rows()
          .find(({ nativeElement }) => nativeElement.id === id)
          ?.nativeElement.focus();

        this.focus.set(null);
      } else {
        this.balanceInput()?.nativeElement.focus();
        this.renameInput()?.nativeElement.focus();
        this.editProfileFields()?.focusType();
      }
    },
  });
}
