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
import {
  budgetPeriodContaining,
  nextBudgetPeriod,
  previousBudgetPeriod,
  formatMoney,
  localCalendarDate,
  parseMoney,
} from '@nive/finance';
import {
  changeHouseholdLedger,
  householdCapacity,
  householdCapacityActionNoticeAt,
  householdCapacityNoticeAt,
  HouseholdCapacityError,
  dueRecurring,
  householdMonth,
  householdMonthSchema,
  recurringExpenseDate,
  type HouseholdChange,
  type HouseholdEntryKind,
  type HouseholdContribution,
  type HouseholdExpense,
  type HouseholdLedger,
  type HouseholdRecurringExpense,
} from '@nive/household';
import { Alert, Button, Field, Heading, Input, Link, LinkButton, Select, Text } from '@nive/web-angular/ui';

import { LedgerDate, formatLedgerMoney } from '../../finance/personal/ledger-view';
import { WorkspaceBackLink } from '../../shared/workspace-back-link';
import { HouseholdStore } from '../household-store';

import { householdCapacityFull } from './household-capacity-message';

type Entry = HouseholdExpense | HouseholdContribution;
type ListedEntry = { kind: HouseholdEntryKind; entry: Entry; memberId: string; text: string };
type Edit = {
  kind: HouseholdEntryKind;
  date: string;
  entry?: Entry;
};
type RecurringEdit = { kind: 'recurring'; entry?: HouseholdRecurringExpense };
type EntrySnapshot = Pick<Edit, 'kind' | 'entry'> | RecurringEdit;
type RecurringReview = { entry: HouseholdRecurringExpense; month: string; date: string };

@Component({
  selector: 'app-household-ledger-view',
  imports: [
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
    NgTemplateOutlet,
    NavigationHeading,
    WorkspaceBackLink,
  ],
  templateUrl: './household-ledger-view.html',
})
export class HouseholdLedgerView {
  private readonly locale = inject(LOCALE_ID);
  private readonly router = inject(Router);

  private readonly focus = signal<'heading' | 'void' | 'recurring' | 'post' | null>(null);

  readonly fragment = input<string | null>(null);
  readonly screen = input('');
  private readonly viewKey = computed(() => `${this.screen()}:${this.fragment() ?? ''}`);
  private readonly confirmingVoid = linkedSignal({ source: this.viewKey, computation: (): ListedEntry | null => null });

  readonly ledger = input.required<HouseholdLedger>();
  private readonly capacity = computed(() => householdCapacity(this.ledger()));

  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('ledgerHeading');
  private readonly confirmButton = viewChild<ElementRef<HTMLButtonElement>>('confirmButton');
  private readonly recurringDescription = viewChild<ElementRef<HTMLInputElement>>('recurringDescription');
  private readonly postButton = viewChild<ElementRef<HTMLButtonElement>>('postButton');

  protected readonly store = inject(HouseholdStore);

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
    computation: ({ screen }): Edit | null => {
      if (screen === 'expenses/edit') {
        const row = untracked(this.selected);

        return row && !row.entry.voided ? { kind: row.kind, date: row.entry.date, entry: row.entry } : null;
      }

      if (screen === 'expenses/add' || screen === 'expenses/contribution') {
        const today = localCalendarDate();
        const month = untracked(this.month);

        return {
          kind: screen === 'expenses/add' ? 'expense' : 'contribution',
          date: today.startsWith(month) ? today : `${month}-01`,
        };
      }

      return null;
    },
  });

  protected readonly recurringDateRange = computed(() => {
    const entry = this.edit()?.entry;

    if (!entry || !('recurringId' in entry) || !entry.recurringId) {
      return null;
    }

    const { start, end } = budgetPeriodContaining('monthly', entry.date);

    return { min: start, max: end };
  });

  readonly month = model(localCalendarDate().slice(0, 7));
  protected readonly totals = computed(() => householdMonth(this.ledger(), this.month()));
  protected readonly due = computed(() => dueRecurring(this.ledger(), this.month()));
  protected readonly owner = computed(() => this.ledger().members[0]);
  protected readonly names = computed(() => new Map(this.ledger().members.map(({ id, name }) => [id, name])));
  protected readonly rows = computed(() => {
    const { expenses, contributions } = this.ledger();
    const rows: ListedEntry[] = [
      ...[...expenses].reverse().map((entry) => ({
        kind: 'expense' as const,
        entry,
        memberId: entry.payerId,
        text: entry.description,
      })),
      ...[...contributions].reverse().map((entry) => ({
        kind: 'contribution' as const,
        entry,
        memberId: entry.memberId,
        text: entry.note ?? '',
      })),
    ];

    return rows.sort((a, b) => b.entry.date.localeCompare(a.entry.date));
  });
  protected readonly monthRows = computed(() =>
    this.rows().filter(({ entry }) => entry.date.startsWith(`${this.month()}-`)),
  );
  protected readonly recent = computed(() =>
    this.monthRows()
      .filter(({ kind, entry }) => kind === 'expense' && !entry.voided)
      .slice(0, 3),
  );
  protected readonly selected = computed(() => {
    const fragment = this.fragment();

    return this.rows().find(
      (row) => fragment === this.entryFragment(row) || fragment === `household-row-${row.kind}${row.entry.id}`,
    );
  });
  protected readonly monthName = computed(() =>
    new Intl.DateTimeFormat(this.locale === 'es' ? 'es-MX' : this.locale, {
      month: 'long',
      timeZone: 'UTC',
    }).format(new Date(`${this.month()}-01T00:00:00Z`)),
  );
  protected readonly editing = computed(() => Boolean(this.recurringEdit() ?? this.confirmingPost()));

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
    if (this.ledger().version === 3) {
      return '';
    }

    const [expense, contribution] = this.capacity();
    const { used, limit, remaining } = kind === 'expense' ? expense : contribution;

    if (used < threshold) {
      return '';
    }

    if (!remaining) {
      return householdCapacityFull({ kind, limit });
    }

    return kind === 'expense'
      ? $localize`:@@householdExpenseCapacityNotice:You’ve used ${used}:used: of ${limit}:limit: expense slots. Voided expenses still count.`
      : $localize`:@@householdContributionCapacityNotice:You’ve used ${used}:used: of ${limit}:limit: contribution slots. Voided contributions still count.`;
  }

  protected entryFragment({ kind, entry }: ListedEntry): string {
    return `${kind}-${entry.id}`;
  }

  protected moveMonth(direction: 'previous' | 'next'): void {
    const month = budgetPeriodContaining('monthly', `${this.month()}-01`);

    const adjacent = direction === 'previous' ? previousBudgetPeriod(month) : nextBudgetPeriod(month);

    this.setMonth(adjacent.start.slice(0, 7));
  }

  protected setMonth(value: string): void {
    if (householdMonthSchema.safeParse(value).success) {
      this.month.set(value);
    }
  }

  protected amount(value: string): string {
    return formatMoney(value, this.ledger().currency);
  }

  protected money(value: string, exact = false): string {
    const currency = this.ledger().currency;

    return formatLedgerMoney(value, currency, this.locale, currency === 'MXN' ? 'narrowSymbol' : 'code', !exact);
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
    this.recurringEdit.set(null);
    this.confirmingPost.set(null);
    this.confirmingVoid.set(null);
    this.error.set('');
    this.message.set('');
  }

  private async apply(change: () => HouseholdChange, original?: EntrySnapshot): Promise<void> {
    if (!this.store.canSave()) {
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

      if (
        this.screen() === 'expenses/add' ||
        this.screen() === 'expenses/contribution' ||
        this.screen() === 'expenses/edit'
      ) {
        await this.router.navigate(['/household/expenses'], { queryParamsHandling: 'preserve', replaceUrl: true });
      }

      this.message.set($localize`:@@householdSaved:Your household change was saved.`);
    } catch (error) {
      if (error instanceof HouseholdCapacityError) {
        this.error.set(error.capacity.map(householdCapacityFull).join(' '));

        return;
      }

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
