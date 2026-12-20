import { Component, LOCALE_ID, afterRenderEffect, computed, inject, input, signal, viewChild } from '@angular/core';
import type { ElementRef } from '@angular/core';
import { budgetPeriodContaining, formatMoney, localCalendarDate, parseMoney } from '@nive/finance';
import {
  changeHouseholdLedger,
  dueRecurring,
  householdEntriesForMonth,
  householdMonth,
  householdMonthSchema,
  recurringExpenseDate,
  type HouseholdChange,
  type HouseholdContribution,
  type HouseholdExpense,
  type HouseholdLedger,
  type HouseholdRecurringExpense,
} from '@nive/household';
import { Button, Card, Field, Heading, Input, Select, Text } from '@nive/web-angular/ui';

import { HouseholdStore } from '../household-store';

import type { SharedExpenseDraft } from './shared-expense-draft';

type EntryKind = 'expense' | 'contribution';
type Entry = HouseholdExpense | HouseholdContribution;
type ListedEntry = { kind: EntryKind; entry: Entry; memberId: string; text: string };
type Edit = {
  kind: EntryKind;
  date: string;
  entry?: Entry;
  draft?: Pick<HouseholdExpense, 'amountMinor' | 'description'>;
};
type RecurringEdit = { kind: 'recurring'; entry?: HouseholdRecurringExpense };
type EntrySnapshot = Pick<Edit, 'kind' | 'entry'> | RecurringEdit;
type RecurringReview = { entry: HouseholdRecurringExpense; month: string; date: string };

@Component({
  selector: 'app-household-ledger-view',
  imports: [Button, Card, Field, Heading, Input, Select, Text],
  templateUrl: './household-ledger-view.html',
})
export class HouseholdLedgerView {
  private readonly locale = inject(LOCALE_ID);

  private readonly focus = signal<'heading' | 'entry' | 'rename' | 'void' | 'recurring' | 'post' | null>(null);
  private readonly confirmingVoid = signal<ListedEntry | null>(null);

  readonly ledger = input.required<HouseholdLedger>();
  private readonly moneyFormatter = computed(
    () =>
      new Intl.NumberFormat(this.locale === 'es' ? 'es-MX' : this.locale, {
        style: 'currency',
        currency: this.ledger().currency,
        currencyDisplay: 'code',
      }),
  );

  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('ledgerHeading');
  private readonly dateInput = viewChild<ElementRef<HTMLInputElement>>('dateInput');
  private readonly renameInput = viewChild<ElementRef<HTMLInputElement>>('renameInput');
  private readonly confirmButton = viewChild<ElementRef<HTMLButtonElement>>('confirmButton');
  private readonly recurringDescription = viewChild<ElementRef<HTMLInputElement>>('recurringDescription');
  private readonly postButton = viewChild<ElementRef<HTMLButtonElement>>('postButton');

  protected readonly store = inject(HouseholdStore);

  protected readonly month = signal(localCalendarDate(new Date()).slice(0, 7));
  protected readonly edit = signal<Edit | null>(null);
  protected readonly recurringEdit = signal<RecurringEdit | null>(null);
  protected readonly confirmingPost = signal<RecurringReview | null>(null);
  protected readonly renaming = signal(false);
  protected readonly message = signal('');
  protected readonly error = signal('');

  protected readonly recurringDateRange = computed(() => {
    const entry = this.edit()?.entry;

    if (!entry || !('recurringId' in entry) || !entry.recurringId) {
      return null;
    }

    const { start, end } = budgetPeriodContaining('monthly', entry.date);

    return { min: start, max: end };
  });
  protected readonly totals = computed(() => householdMonth(this.ledger(), this.month()));
  protected readonly due = computed(() => dueRecurring(this.ledger(), this.month()));
  protected readonly owner = computed(() => this.ledger().members[0]);
  protected readonly names = computed(() => new Map(this.ledger().members.map(({ id, name }) => [id, name])));
  protected readonly rows = computed(() => {
    const { expenses, contributions } = householdEntriesForMonth(this.ledger(), this.month());
    const rows: ListedEntry[] = [
      ...expenses.map((entry) => ({
        kind: 'expense' as const,
        entry,
        memberId: entry.payerId,
        text: entry.description,
      })),
      ...contributions.map((entry) => ({
        kind: 'contribution' as const,
        entry,
        memberId: entry.memberId,
        text: entry.note ?? '',
      })),
    ];

    return rows.sort((a, b) => b.entry.date.localeCompare(a.entry.date));
  });

  protected readonly payerLabel = $localize`:@@householdPayer:Paid by`;
  protected readonly contributorLabel = $localize`:@@householdContributor:Contributed by`;
  protected readonly descriptionLabel = $localize`:@@householdDescription:Description`;
  protected readonly cancelLabel = $localize`:@@householdCancel:Cancel`;
  protected readonly noteLabel = $localize`:@@householdNote:Note (optional)`;

  readonly editing = computed(
    () =>
      this.renaming() || Boolean(this.edit() ?? this.confirmingVoid() ?? this.recurringEdit() ?? this.confirmingPost()),
  );

  focusHeading(): void {
    this.heading()?.nativeElement.focus();
  }

  reviewSharedExpense(draft: SharedExpenseDraft): void {
    this.clearEditor();

    if (draft.amount.currency !== this.ledger().currency) {
      this.error.set(
        $localize`:@@householdSharedCurrencyMismatch:This expense uses a different currency. Choose an expense in your household’s currency.`,
      );

      return;
    }

    this.setMonth(draft.date.slice(0, 7));
    this.edit.set({
      kind: 'expense',
      date: draft.date,
      draft: {
        amountMinor: draft.amount.minor,
        description: draft.note || $localize`:@@householdSharedExpense:Shared expense`,
      },
    });

    this.focus.set('entry');
  }

  startEntry(kind: EntryKind, entry?: Entry): void {
    const today = localCalendarDate();
    const fallback = today.startsWith(this.month()) ? today : `${this.month()}-01`;

    this.clearEditor();
    this.edit.set({ kind, entry, date: entry?.date ?? fallback });
    this.focus.set('entry');
  }

  protected setMonth(value: string): void {
    if (householdMonthSchema.safeParse(value).success) {
      this.month.set(value);
    }
  }

  protected amount(value: string): string {
    return formatMoney(value, this.ledger().currency);
  }

  protected money(value: string): string {
    // Intl accepts a decimal string without rounding large balances through a Number.
    return this.moneyFormatter().format(this.amount(value) as unknown as number);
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
    if (!entry) {
      return '';
    }

    return 'description' in entry ? entry.description : (entry.note ?? '');
  }

  protected startRename(): void {
    this.clearEditor();
    this.renaming.set(true);
    this.focus.set('rename');
  }

  protected startRecurring(entry?: HouseholdRecurringExpense): void {
    this.clearEditor();
    this.recurringEdit.set({ kind: 'recurring', entry });
    this.focus.set('recurring');
  }

  protected async submitRecurring(event: Event, form: HTMLFormElement, edit: RecurringEdit): Promise<void> {
    event.preventDefault();

    await this.apply(() => {
      const fields = new FormData(form);

      return {
        kind: edit.entry ? 'edit-recurring' : 'add-recurring',
        value: {
          id: edit.entry?.id ?? crypto.randomUUID(),
          description: String(fields.get('description') ?? ''),
          payerId: String(fields.get('member') ?? ''),
          amountMinor: this.readAmount(fields),
          dayOfMonth: Number(fields.get('day')),
        },
      };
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

    this.confirmingPost.set({ entry, month, date: recurringExpenseDate(month, entry.dayOfMonth) });
    this.focus.set('post');
  }

  protected confirmRecurring({ entry, month }: RecurringReview): Promise<void> {
    return this.apply(
      () => ({ kind: 'post-recurring', recurringId: entry.id, month, expenseId: crypto.randomUUID() }),
      { kind: 'recurring', entry },
    );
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

  protected async submitEntry(event: Event, form: HTMLFormElement, edit: Edit): Promise<void> {
    event.preventDefault();

    await this.apply(() => {
      const fields = new FormData(form);
      const memberId = String(fields.get('member') ?? '');
      const text = String(fields.get('description') ?? '');
      const common = {
        id: edit.entry?.id ?? crypto.randomUUID(),
        date: String(fields.get('date') ?? ''),
        amountMinor: this.readAmount(fields),
      };

      if (edit.kind === 'expense') {
        return {
          kind: edit.entry ? 'edit-expense' : 'add-expense',
          value: { ...common, payerId: memberId, description: text },
        };
      }

      return {
        kind: edit.entry ? 'edit-contribution' : 'add-contribution',
        value: { ...common, memberId, note: text || undefined },
      };
    }, edit);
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

  private readAmount(fields: FormData): string {
    return parseMoney(
      String(fields.get('amount') ?? '')
        .trim()
        .replace(',', '.'),
      this.ledger().currency,
    );
  }

  private clearEditor(): void {
    this.edit.set(null);
    this.recurringEdit.set(null);
    this.confirmingPost.set(null);
    this.renaming.set(false);
    this.confirmingVoid.set(null);
    this.error.set('');
    this.message.set('');
  }

  private async apply(change: () => HouseholdChange, original?: EntrySnapshot): Promise<void> {
    if (!this.store.canWrite()) {
      return;
    }

    this.error.set('');
    this.message.set('');

    try {
      const operation = change();

      await this.store.save((ledger) => {
        if (!ledger || !this.entryMatches(ledger, original)) {
          throw new Error('household_ledger_changed');
        }

        return changeHouseholdLedger(ledger, operation);
      });

      if ('value' in operation && 'date' in operation.value) {
        this.setMonth(operation.value.date.slice(0, 7));
      }

      this.cancel();
      this.message.set($localize`:@@householdSaved:Your household change was saved.`);
    } catch (error) {
      if (error instanceof Error && error.message === 'household_recurring_posted') {
        this.error.set(
          $localize`:@@householdRecurringAlreadyPosted:This expense has already been recorded for this month.`,
        );

        return;
      }

      if (error instanceof Error && error.message === 'household_recurring_month') {
        this.error.set(
          $localize`:@@householdRecurringMonth:Choose a date in the original month for this recurring expense.`,
        );

        return;
      }

      this.error.set($localize`:@@householdSaveError:Couldn’t save the change. Check the details and try again.`);
    }
  }

  private entryMatches(ledger: HouseholdLedger, original?: EntrySnapshot): boolean {
    const entry = original?.entry;

    if (!original || !entry) {
      return true;
    }

    let entries: (Entry | HouseholdRecurringExpense)[] | undefined;

    if (original.kind === 'recurring') {
      entries = ledger.recurring;
    } else {
      entries = original.kind === 'expense' ? ledger.expenses : ledger.contributions;
    }

    const current = entries?.find(({ id }) => id === entry.id);

    return JSON.stringify(current) === JSON.stringify(entry);
  }

  private readonly focusEditor = afterRenderEffect({
    write: () => {
      const focus = this.focus();

      if (focus === 'heading') {
        this.focusHeading();
      } else if (focus === 'entry') {
        this.dateInput()?.nativeElement.focus();
      } else if (focus === 'rename') {
        this.renameInput()?.nativeElement.focus();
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
