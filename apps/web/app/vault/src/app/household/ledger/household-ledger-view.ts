import { ActionRow, actionRowIcons } from '@nive/web-angular/shared/action-row/action-row';
import { MoreOptions } from '@nive/web-angular/shared/more-options/more-options';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import {
  Component,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  input,
  linkedSignal,
  model,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { Router, RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { shiftSpendingMonth, formatMoney, localCalendarDate, merchantWritesEnabled } from '@nive/finance';
import {
  householdCapacity,
  changeHouseholdMerchants,
  householdCapacityActionNoticeAt,
  householdCapacityNoticeAt,
  dueRecurring,
  householdMonth,
  householdToPay,
  householdSpending,
  householdGroups,
  householdAccounts,
  householdAccountBalances,
  maxHouseholdAccounts,
  householdUsesPurchaseFields,
  householdMonthSchema,
  recurringExpenseDate,
  type HouseholdChange,
  type HouseholdEntryKind,
  type HouseholdLedger,
  type HouseholdRecurringExpense,
} from '@nive/household';
import { Alert, Button, Field, Heading, Input, Link, LinkButton, Select, Text } from '@nive/web-angular/ui';

import { injectFinanceSaveFeedback } from '../../finance/finance-save-notice';
import { ExpenseMerchant } from '../../finance/merchants/expense-merchant/expense-merchant';
import {
  expenseMerchantChoice,
  merchantDirectoryVisible,
  type MerchantSelection,
  type NewExpenseMerchant,
} from '../../finance/merchants/merchant-view';
import { LedgerDay } from '../../finance/personal/ledger-day';
import { LedgerDate, formatLedgerMoney, ledgerDayFormatter } from '../../finance/personal/ledger-view';
import { OverviewAccounts } from '../../shared/overview-accounts/overview-accounts';
import { PeriodControl } from '../../shared/period-control/period-control';
import { ToPay, type ToPayGroup } from '../../shared/to-pay/to-pay';
import { WorkspaceBackLink } from '../../shared/workspace-back-link';
import { HouseholdAccountPicker } from '../account-picker/account-picker';
import { HouseholdExpenseAccount } from '../expense-account/expense-account';
import { HouseholdStore } from '../household-store';
import { ExpenseItemsDetail } from '../../shared/expense-items/expense-items-detail';
import { ExpenseItemsEditor } from '../../shared/expense-items/expense-items-editor';

import { householdCapacityNotice } from './household-capacity-message';
import {
  householdEntryChange,
  householdEntryAmount,
  householdRecurringChange,
  householdEntryMatches,
  applyHouseholdEntryChange,
  householdEditor,
  householdEntrySaveFeedback,
  type Edit,
  type EntrySnapshot,
  type RecurringEdit,
  householdEntryDateRange,
  householdExpenseItemsFor,
} from './household-entry-form';
import {
  type Entry,
  type ListedEntry,
  entriesByDay,
  findHouseholdEntry,
  householdComparison,
  householdMonthChoices,
  householdPaidShares,
  householdRows,
  householdShortcuts,
  listedEntry,
} from './household-ledger-display';

const householdPageSize = 25;

type RecurringReview = { entry: HouseholdRecurringExpense; month: string; date: string; expenseId: string };

@Component({
  selector: 'app-household-ledger-view',
  imports: [
    ActionRow,
    MoreOptions,
    WelcomeArt,
    Alert,
    Button,
    Field,
    Heading,
    Input,
    Link,
    LinkButton,
    Select,
    Text,
    RouterLink,
    LedgerDate,
    ExpenseItemsDetail,
    ExpenseItemsEditor,
    ExpenseMerchant,
    HouseholdExpenseAccount,
    HouseholdAccountPicker,
    OverviewAccounts,
    PeriodControl,
    NgTemplateOutlet,
    NavigationHeading,
    WorkspaceBackLink,
    ToPay,
  ],
  templateUrl: './household-ledger-view.html',
  styleUrl: './household-ledger-view.css',
})
export class HouseholdLedgerView {
  private readonly locale = inject(LOCALE_ID);
  private readonly router = inject(Router);
  private readonly today = inject(LedgerDay).today;

  private readonly itemEditor = viewChild(ExpenseItemsEditor);

  private readonly focus = signal<'heading' | 'void' | 'recurring' | 'post' | null>(null);

  readonly fragment = input<string | null>(null);
  readonly screen = input('');
  private readonly viewKey = computed(() => `${this.screen()}:${this.fragment() ?? ''}`);
  private readonly draftEntryId = linkedSignal({ source: this.viewKey, computation: (): string | null => null });
  private readonly confirmingVoid = linkedSignal({ source: this.viewKey, computation: (): ListedEntry | null => null });

  readonly month = model(localCalendarDate().slice(0, 7));

  private readonly requestedPage = linkedSignal({ source: this.month, computation: () => 1 });

  readonly ledger = input.required<HouseholdLedger>();

  private readonly capacity = computed(() => householdCapacity(this.ledger()));
  private readonly spending = computed(() => householdSpending(this.ledger()).get(this.ledger().currency) ?? new Map());

  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('ledgerHeading');
  private readonly confirmButton = viewChild<ElementRef<HTMLButtonElement>>('confirmButton');
  private readonly recurringDescription = viewChild<ElementRef<HTMLInputElement>>('recurringDescription');
  private readonly postButton = viewChild<ElementRef<HTMLButtonElement>>('postButton');
  private readonly dateLocale = this.locale === 'es' ? 'es-MX' : this.locale;
  private readonly longMonth = new Intl.DateTimeFormat(this.dateLocale, { month: 'long', timeZone: 'UTC' });
  private readonly dayMonth = ledgerDayFormatter(this.dateLocale, 'long');
  private readonly shortDayMonth = ledgerDayFormatter(this.dateLocale, 'short');

  protected readonly store = inject(HouseholdStore);
  private readonly saveFeedback = injectFinanceSaveFeedback('household', () => Boolean(this.store.ledger()));

  protected readonly recurringEdit = linkedSignal({
    source: this.viewKey,
    computation: (): RecurringEdit | null => null,
  });
  protected readonly confirmingPost = linkedSignal({
    source: this.viewKey,
    computation: (): RecurringReview | null => null,
  });
  protected readonly message = linkedSignal({ source: this.viewKey, computation: () => '' });
  protected readonly error = linkedSignal({ source: this.viewKey, computation: () => '' });
  protected readonly edit = linkedSignal({
    source: () => ({ screen: this.screen(), fragment: this.fragment() }),
    computation: ({ screen }) => householdEditor(screen, untracked(this.month), untracked(this.selected)),
  });
  protected readonly editorAccount = linkedSignal({
    source: () => ({ edit: this.edit(), fragment: this.fragment() }),
    computation: ({ edit, fragment }) => {
      if (edit?.entry) {
        return edit.entry.accountId ?? '';
      }

      return edit && untracked(this.accounts).some(({ id, archived }) => id === fragment && !archived)
        ? (fragment ?? '')
        : '';
    },
  });
  protected readonly merchantSelection = linkedSignal({
    source: this.edit,
    computation: (edit): MerchantSelection | undefined => {
      const entry = edit?.entry;

      return entry && 'merchantId' in entry && entry.merchantId ? { merchantId: entry.merchantId } : undefined;
    },
  });
  protected readonly merchantDescription = linkedSignal({
    source: this.edit,
    computation: (edit) => this.description(edit?.entry),
  });

  protected readonly accounts = computed(() => this.ledger().accounts ?? []);
  protected readonly accountRows = computed(() =>
    householdAccountBalances(this.ledger()).map((account) => ({
      ...account,
      balance: this.money(account.balanceMinor),
    })),
  );
  protected readonly accountNames = computed(() => new Map(this.accounts().map(({ id, name }) => [id, name])));
  protected readonly showAccounts = computed(
    () => this.accounts().length > 0 || this.store.accountsAvailable?.() === true,
  );
  protected readonly hasRoomForAccount = computed(() => this.accounts().length < maxHouseholdAccounts);
  protected readonly entryReturn = computed(() => {
    const id = this.fragment();
    const account = this.screen() === 'expenses/contribution' && this.accountNames().has(id ?? '');

    return {
      path: account ? '/household/accounts/detail' : '/household/expenses',
      id: account ? (id ?? undefined) : undefined,
    };
  });
  protected readonly recurringDateRange = computed(() => householdEntryDateRange(this.edit()?.entry));
  protected readonly accountLabels = computed(() => householdAccounts(this.ledger()));
  protected readonly groups = computed(() => householdGroups(this.ledger()));
  protected readonly needsAssistantUpdate = computed(() => !householdUsesPurchaseFields(this.ledger()));
  protected readonly months = computed(() => householdMonthChoices(this.ledger(), this.locale));
  protected readonly previousMonth = computed(() => this.adjacentMonth(-1));
  protected readonly nextMonth = computed(() => this.adjacentMonth(1));
  protected readonly totals = computed(() => householdMonth(this.ledger(), this.month()));
  protected readonly comparison = computed(() =>
    householdComparison(this.spending(), this.month(), this.today(), this.ledger().currency, this.dateLocale),
  );
  protected readonly paidShares = computed(() => householdPaidShares(this.totals()));
  protected readonly due = computed(() => dueRecurring(this.ledger(), this.month()));
  protected readonly owner = computed(() => this.ledger().members[0]);
  protected readonly names = computed(() => new Map(this.ledger().members.map(({ id, name }) => [id, name])));
  protected readonly monthRows = computed(() => householdRows(this.ledger(), this.month()));
  protected readonly pageCount = computed(() => Math.max(1, Math.ceil(this.monthRows().length / householdPageSize)));
  protected readonly entryPage = computed(() => Math.min(this.requestedPage(), this.pageCount()));
  protected readonly visibleRows = computed(() => {
    const start = (this.entryPage() - 1) * householdPageSize;

    return this.monthRows().slice(start, start + householdPageSize);
  });
  protected readonly dayGroups = computed(() => entriesByDay(this.visibleRows()));
  protected readonly recent = computed(() =>
    this.monthRows()
      .filter(({ kind }) => kind === 'expense')
      .slice(0, 3),
  );
  protected readonly selected = computed(() => findHouseholdEntry(this.ledger(), this.fragment()));
  protected readonly monthName = computed(() => this.longMonth.format(new Date(`${this.month()}-01T00:00:00Z`)));
  protected readonly showMerchants = computed(() => merchantDirectoryVisible(this.ledger().merchants ?? []));
  protected readonly warnItems = computed(() => this.ledger().expenses.every(({ items }) => !items?.length));
  protected readonly toPay = computed<ToPayGroup[]>(() => {
    const today = this.today();

    if (this.month() !== today.slice(0, 7)) {
      return [];
    }

    const ledger = this.ledger();
    const { currency } = ledger;
    const { current, next } = householdToPay(ledger, today);

    return [current, next]
      .filter(({ items }) => items.length > 0)
      .map(({ period, items, totalMinor, withoutAmount }) => ({
        period,
        items: items.map((item) => ({
          ...item,
          currency,
          path: item.kind === 'purchase' ? '/household/purchases/detail' : '/household/expenses/recurring',
          fragment: item.kind === 'purchase' ? item.id : item.month,
        })),
        totals: [{ currency, totalMinor }],
        withoutAmount,
      }));
  });

  protected readonly merchantWritesEnabled = merchantWritesEnabled;
  protected readonly shortcuts = householdShortcuts;
  protected readonly icons = actionRowIcons;
  protected readonly expenseItems = householdExpenseItemsFor;
  protected readonly actionNoticeAt = householdCapacityActionNoticeAt;
  protected readonly overviewNoticeAt = householdCapacityNoticeAt;
  protected readonly payerLabel = $localize`:@@householdPayer:Paid by`;
  protected readonly contributorLabel = $localize`:@@householdContributor:Contributed by`;
  protected readonly descriptionLabel = $localize`:@@householdDescription:Description`;
  protected readonly cancelLabel = $localize`:@@householdCancel:Cancel`;
  protected readonly detailNoteLabel = $localize`:@@householdDetailNote:Note`;
  protected readonly noteLabel = $localize`:@@householdNote:Note (optional)`;

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly canInvite = input(false, { alias: 'can-invite' });

  focusHeading(): void {
    this.heading()?.nativeElement.focus();
  }

  protected capacityNotice(kind: HouseholdEntryKind, threshold: number): string {
    return householdCapacityNotice(this.capacity(), kind, threshold, this.locale);
  }

  protected entryFragment({ kind, entry }: ListedEntry): string {
    return `${kind}-${entry.id}`;
  }

  protected moveEntryPage(direction: -1 | 1): void {
    this.requestedPage.set(this.entryPage() + direction);
  }

  protected moveMonth(direction: -1 | 1): void {
    const adjacent = direction === -1 ? this.previousMonth() : this.nextMonth();

    if (adjacent && !this.confirmingPost()) {
      this.setMonth(adjacent);
    }
  }

  protected dayLabel(date: string, short = false): string {
    return (short ? this.shortDayMonth : this.dayMonth).format(new Date(`${date}T00:00:00Z`));
  }

  protected setMonth(value: string): void {
    if (householdMonthSchema.safeParse(value).success) {
      this.month.set(value);
    }
  }

  protected amount(value: string): string {
    return formatMoney(value, this.ledger().currency);
  }

  protected money(value: string, display: 'own' | 'code' = 'own'): string {
    return formatLedgerMoney(value, this.ledger().currency, this.locale, display, true);
  }

  protected participant(entry: Entry | undefined): string {
    if (!entry) {
      return this.owner().id;
    }

    return 'payerId' in entry ? entry.payerId : entry.memberId;
  }

  protected participants(current: string) {
    const active = new Set(this.store.activeMembers().map(({ id }) => id));

    return this.ledger().members.filter(({ id }) => id === current || active.has(id));
  }

  protected description(entry: Entry | undefined): string {
    return entry ? listedEntry(entry).text : '';
  }

  protected startRecurring(entry?: HouseholdRecurringExpense): void {
    this.clearEditor();
    this.recurringEdit.set({ kind: 'recurring', entry, id: entry?.id ?? crypto.randomUUID() });
    this.focus.set('recurring');
  }

  protected async submitRecurring(event: Event, form: HTMLFormElement, edit: RecurringEdit): Promise<void> {
    event.preventDefault();

    const fields = new FormData(form);

    await this.apply(() => {
      const amount = householdEntryAmount(fields, this.ledger().currency);

      return householdRecurringChange(fields, edit, amount);
    }, edit);
  }

  protected toggleRecurring(entry: HouseholdRecurringExpense): Promise<void> {
    return this.apply(() => ({ kind: entry.active ? 'pause-recurring' : 'resume-recurring', id: entry.id }), {
      kind: 'recurring',
      entry,
    });
  }

  protected reviewRecurring(entry: HouseholdRecurringExpense): void {
    this.clearEditor();
    const month = this.month();

    this.confirmingPost.set({
      entry,
      month,
      date: recurringExpenseDate(month, entry.dayOfMonth),
      expenseId: crypto.randomUUID(),
    });

    this.focus.set('post');
  }

  protected confirmRecurring({ entry, month, expenseId }: RecurringReview): Promise<void> {
    return this.apply(() => ({ kind: 'post-recurring', recurringId: entry.id, month, expenseId }), {
      kind: 'recurring',
      entry,
    });
  }

  protected reviewVoid(row: ListedEntry): void {
    this.clearEditor();
    this.confirmingVoid.set(row);
    this.focus.set('void');
  }

  protected voiding(row: ListedEntry) {
    const pending = this.confirmingVoid();

    return pending?.kind === row.kind && pending.entry.id === row.entry.id ? pending : null;
  }

  protected cancel(): void {
    this.clearEditor();
    this.focus.set('heading');
  }

  protected readonly memoryWriteHeld = () => this.store.volatileWrite?.() ?? false;

  protected async submitEntry(event: Event, form: HTMLFormElement, edit: Edit): Promise<void> {
    event.preventDefault();
    const fields = new FormData(form);
    const selection = merchantWritesEnabled && edit.kind === 'expense' ? this.merchantSelection() : undefined;
    const { merchantId, newMerchant } = expenseMerchantChoice(selection);

    await this.apply(
      () => {
        const id = edit.entry?.id ?? this.draftEntryId() ?? crypto.randomUUID();
        const amountMinor = householdEntryAmount(fields, this.ledger().currency);
        const items = this.itemEditor()?.read(amountMinor);

        this.draftEntryId.set(id);

        return items === null ? null : householdEntryChange(edit, fields, id, { amountMinor, merchantId }, items);
      },
      edit,
      newMerchant,
    );
  }

  protected async rename(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();
    const name = String(new FormData(form).get('name') ?? '');

    await this.apply(() => ({ kind: 'rename-member', id: this.owner().id, name }));
  }

  protected confirmVoid(row: ListedEntry): Promise<void> {
    return this.apply(
      () => ({ kind: row.kind === 'expense' ? 'void-expense' : 'void-contribution', id: row.entry.id }),
      row,
    );
  }

  private adjacentMonth(direction: -1 | 1): string | undefined {
    const month = shiftSpendingMonth(this.month(), direction);

    return householdMonthSchema.safeParse(month).success ? month : undefined;
  }

  private clearEditor(): void {
    this.recurringEdit.set(null);
    this.confirmingPost.set(null);
    this.confirmingVoid.set(null);
    this.error.set('');
    this.message.set('');
  }

  private async apply(
    change: () => HouseholdChange | null,
    original?: EntrySnapshot,
    newMerchant?: NewExpenseMerchant,
  ): Promise<void> {
    if (!this.store.canSave()) {
      return;
    }

    this.error.set('');
    this.message.set('');
    const save = this.saveFeedback();

    try {
      const operation = change();

      if (!operation) {
        return;
      }

      await this.store.save(
        (ledger) => {
          if (!ledger || !householdEntryMatches(ledger, original)) {
            throw new Error('household_ledger_changed');
          }

          const prepared = newMerchant
            ? changeHouseholdMerchants(ledger, { kind: 'add', value: { name: newMerchant.name } }, newMerchant.id)
            : ledger;

          return applyHouseholdEntryChange(prepared, operation);
        },
        undefined,
        save.beforeWrite,
      );

      if (this.memoryWriteHeld()) {
        return;
      }

      if ('value' in operation && 'date' in operation.value) {
        this.setMonth(operation.value.date.slice(0, 7));
      }

      this.cancel();

      if (
        this.screen() === 'expenses/add' ||
        this.screen() === 'expenses/contribution' ||
        this.screen() === 'expenses/edit'
      ) {
        const { path, id } = this.entryReturn();

        await this.router.navigate([path], {
          fragment: id,
          queryParamsHandling: 'preserve',
          replaceUrl: true,
        });
      }

      this.message.set($localize`:@@householdSaved:Your household change was saved.`);
    } catch (error) {
      save.reportFailure(() => {
        const feedback = householdEntrySaveFeedback(error, this.locale);

        if (this.memoryWriteHeld() && feedback?.kind === 'message') {
          return;
        }

        if (feedback?.kind === 'message') {
          this.message.set(feedback.text);
        } else if (feedback) {
          this.error.set(feedback.text);
        }
      });
    }
  }

  private readonly focusEditor = afterRenderEffect({
    write: () => {
      const focus = this.focus();

      if (focus === 'heading') {
        this.focusHeading();
      } else if (focus === 'void') {
        this.confirmButton()?.nativeElement.focus();
      } else if (focus === 'recurring') {
        this.recurringDescription()?.nativeElement.focus();
      } else if (focus === 'post') {
        this.postButton()?.nativeElement.focus();
      }

      this.focus.set(null);
    },
  });
}
