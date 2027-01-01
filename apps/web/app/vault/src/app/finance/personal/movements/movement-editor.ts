import {
  ChangeDetectionStrategy,
  Component,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import type { ElementRef } from '@angular/core';
import { RouterLink } from '@angular/router';
import { FormField, form, maxLength, required, type SchemaFn } from '@angular/forms/signals';
import {
  distinctLedgerLabel,
  formatMoney,
  ledgerLabel,
  movementInput,
  movementKind,
  merchantWritesEnabled,
  parseMoney,
  positiveMinor,
  type FinanceOperation,
  type Ledger,
  type MovementInput,
} from '@nive/finance';
import { Button, Field, Heading, Input, LinkButton, Select, Text } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { ExpenseItemsEditor } from '../../../shared/expense-items/expense-items-editor';
import { ExpenseMerchant } from '../../merchants/expense-merchant/expense-merchant';
import { expenseMerchantChoice, type MerchantSelection, type NewExpenseMerchant } from '../../merchants/merchant-view';
import { LedgerChanges } from '../ledger-changes';
import { LedgerStore } from '../ledger-store';
import { ledgerCurrencyDisplay, localDate, movementName } from '../ledger-view';

type Movement = Ledger['movements'][number];

type MovementDraft = {
  kind: MovementInput['kind'];
  accountId: string;
  destinationId: string;
  goalId: string;
  amount: string;
  date: string;
  category: string;
  note: string;
};

const movementForm: SchemaFn<MovementDraft> = (path) => {
  required(path.accountId);
  required(path.amount);
  required(path.date);
  required(path.destinationId, { when: ({ valueOf }) => valueOf(path.kind) === 'transfer' });
  maxLength(path.amount, 23);
  maxLength(path.category, 80);
  maxLength(path.note, 140);
};

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  selector: 'app-movement-editor',
  imports: [
    ActionRow,
    Button,
    ExpenseItemsEditor,
    ExpenseMerchant,
    Field,
    FormField,
    Heading,
    Input,
    LinkButton,
    RouterLink,
    Select,
    Text,
  ],
  templateUrl: './movement-editor.html',
})
export class MovementEditor {
  private readonly store = inject(LedgerStore);
  private readonly changes = inject(LedgerChanges);
  private readonly workspace = inject(VaultWorkspace);

  private readonly itemEditor = viewChild(ExpenseItemsEditor);

  private readonly draft = linkedSignal(() => this.initialDraft());
  private readonly focusNewEntry = signal(false);

  protected readonly ledger = this.store.ledger;

  readonly original = input<Movement | null>(null);

  private readonly originalCurrency = computed(
    () => this.ledger()?.accounts.find(({ id }) => id === this.original()?.movement.accountId)?.currency,
  );
  private readonly hasEntry = computed(() => {
    const { amount, category, note, goalId } = this.draft();

    return Boolean(amount || category || note || goalId);
  });

  private readonly heading = viewChild<ElementRef<HTMLElement>>('editorHeading');
  private readonly kindInput = viewChild<ElementRef<HTMLSelectElement>>('kindInput');

  protected readonly amountError = signal('');
  protected readonly sourceError = signal('');
  protected readonly destinationError = signal('');
  protected readonly goalError = signal('');
  protected readonly categoryError = signal('');
  protected readonly dateError = signal('');
  protected readonly saving = signal(false);
  protected readonly merchantSelection = linkedSignal<MerchantSelection | undefined>(() => {
    const movement = this.original()?.movement;

    return movement?.kind === 'expense' && movement.merchantId ? { merchantId: movement.merchantId } : undefined;
  });

  protected readonly fields = form(this.draft, movementForm);

  protected readonly currencyDisplay = computed(() => ledgerCurrencyDisplay(this.ledger()));
  protected readonly editable = computed(() => this.workspace.canWriteObject() && !this.changes.busy());
  protected readonly activeAccounts = computed(() => this.ledger()?.accounts.filter(({ archived }) => !archived) ?? []);
  protected readonly latest = computed(() => {
    const original = this.original();

    return this.ledger()?.movements.find(({ id, revision }) => id === original?.id && revision !== original.revision);
  });
  protected readonly expense = computed(() => this.draft().kind === 'expense');
  protected readonly merchantEligible = computed(() => {
    const original = this.original();

    if (!merchantWritesEnabled || !this.expense()) {
      return false;
    }

    return (
      !original || (movementKind(original) === 'expense' && original.pendingHouseholdCopy?.kind !== 'contribution')
    );
  });
  protected readonly merchantDescription = computed(() => this.draft().note.trim() || this.draft().category.trim());
  protected readonly originalItems = computed(() => {
    const movement = this.original()?.movement;

    return movement?.kind === 'expense' ? movement.items : undefined;
  });
  protected readonly warnItems = computed(
    () => !this.ledger()?.movements.some(({ movement }) => movement.kind === 'expense' && movement.items !== undefined),
  );
  protected readonly transfer = computed(() => this.draft().kind === 'transfer');
  protected readonly canSubmit = computed(() => this.editable() && !this.latest()?.voided);
  protected readonly prefix = computed(() => (this.original() ? 'personal-edit' : 'personal-add'));
  protected readonly source = computed(() => this.ledger()?.accounts.find(({ id }) => id === this.draft().accountId));
  protected readonly sources = computed(() => {
    const original = this.original();
    const code = this.originalCurrency();
    const retained = this.hasEntry() ? this.draft().accountId : undefined;

    return (
      this.ledger()?.accounts.filter(
        (account) =>
          (!code || account.currency === code) &&
          (!account.archived || account.id === original?.movement.accountId || account.id === retained),
      ) ?? []
    );
  });
  protected readonly destinations = computed(() => {
    const original = this.original()?.movement;
    const source = this.source();
    const existing = original?.kind === 'transfer' ? original.destinationId : undefined;
    const retained = this.hasEntry() ? this.draft().destinationId : undefined;

    return (
      this.ledger()?.accounts.filter(
        (account) =>
          account.id !== source?.id &&
          (!source || account.currency === source.currency) &&
          (!account.archived || account.id === existing || account.id === retained),
      ) ?? []
    );
  });
  protected readonly goals = computed(() => {
    const { accountId, destinationId } = this.draft();
    const source = this.source();

    return (this.ledger()?.goals ?? []).filter(
      (goal) =>
        goal.currency === source?.currency && (goal.accountId === accountId || goal.accountId === destinationId),
    );
  });
  protected readonly unavailableGoal = computed(() => {
    const { goalId } = this.draft();

    return Boolean(goalId && this.goals().every(({ id }) => id !== goalId));
  });

  protected readonly movementName = movementName;

  readonly routed = input(false);
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly goalId = input('', { alias: 'goal-id' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly initialKind = input<MovementInput['kind']>('expense', { alias: 'initial-kind' });
  readonly saved = output<string>();
  readonly added = output();
  readonly cancelled = output();
  readonly reviewing = input(false);

  readonly save = input.required<(operation: FinanceOperation, newMerchant?: NewExpenseMerchant) => Promise<boolean>>();

  protected goalLabel(goal: NonNullable<Ledger['goals']>[number]): string {
    return distinctLedgerLabel(this.ledger()?.goals ?? [], goal);
  }

  protected archivedDestination(id: string): boolean {
    const original = this.original()?.movement;

    return original?.kind !== 'transfer' || original.destinationId !== id;
  }

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();

    if (!this.canSubmit() || this.saving()) {
      return;
    }

    const draft = this.draft();
    const selection = this.merchantEligible() ? this.merchantSelection() : undefined;
    const { merchantId, newMerchant } = expenseMerchantChoice(selection);
    const movement = this.validate(draft, merchantId ?? undefined);
    const category = draft.category.trim();
    const validCategory = !category || ledgerLabel.safeParse(category).success;
    const validGoal = !this.transfer() || !this.unavailableGoal();

    this.categoryError.set(
      validCategory ? '' : $localize`:@@personalCategoryInvalid:Enter a category of up to 80 characters.`,
    );

    this.goalError.set(
      validGoal
        ? ''
        : $localize`:@@personalGoalTransferInvalid:Choose a goal for one of the transfer accounts in the transfer currency.`,
    );

    if (!movement || !validCategory || !validGoal) {
      return;
    }

    this.saving.set(true);

    try {
      const original = this.original();

      if (original) {
        const changes = this.changesToMovement(original, movement, category);

        const saved = await this.applyEdit(original.id, changes, newMerchant);

        if (saved) {
          this.saved.emit(original.id);
        }

        return;
      }

      await this.addMovement(draft, movement, category, newMerchant);
    } finally {
      this.saving.set(false);
    }
  }

  private async addMovement(
    draft: MovementDraft,
    movement: MovementInput,
    category: string,
    newMerchant?: NewExpenseMerchant,
  ): Promise<void> {
    const movementId = crypto.randomUUID();

    const saved = await this.save()(
      {
        kind: 'add_transaction',
        movementId,
        movement,
        category: category || undefined,
      },
      newMerchant,
    );

    if (!saved) {
      return;
    }

    this.resetSavedEntry(draft);

    if (this.routed()) {
      this.added.emit();
    } else {
      this.focusNewEntry.set(true);
    }
  }

  private resetSavedEntry(draft: MovementDraft): void {
    this.fields().reset(this.nextDraft(draft));
    this.itemEditor()?.reset();
    this.merchantSelection.set(undefined);
  }

  private nextDraft(draft: MovementDraft): MovementDraft {
    const accounts = this.activeAccounts();
    const transfer = draft.kind === 'transfer';
    const previousSource = accounts.find(({ id }) => id === draft.accountId);
    const transferSource =
      transfer && !previousSource
        ? accounts.find((account) =>
            accounts.some(({ id, currency }) => id !== account.id && currency === account.currency),
          )
        : undefined;
    const source = previousSource ?? transferSource ?? accounts[0];
    const destinations = accounts.filter(({ id, currency }) => id !== source?.id && currency === source?.currency);
    const destination = destinations.find(({ id }) => id === draft.destinationId) ?? destinations[0];

    return {
      ...draft,
      accountId: source?.id ?? '',
      destinationId: transfer ? (destination?.id ?? '') : '',
      goalId: '',
      amount: '',
      category: '',
      note: '',
    };
  }

  private applyEdit(
    id: string,
    changes: Extract<FinanceOperation, { kind: 'edit_transaction' }>['changes'],
    newMerchant?: NewExpenseMerchant,
  ): Promise<boolean> {
    if (!Object.keys(changes).length) {
      return Promise.resolve(true);
    }

    return this.save()({ kind: 'edit_transaction', movementId: id, changes }, newMerchant);
  }

  private initialDraft(): MovementDraft {
    const original = this.original();
    const code = this.originalCurrency();

    if (!original || !code) {
      const draft: MovementDraft = {
        kind: this.initialKind(),
        accountId: '',
        destinationId: '',
        goalId: '',
        amount: '',
        date: localDate(),
        category: '',
        note: '',
      };

      if (!this.routed()) {
        return draft;
      }

      const goalId = this.goalId();

      return untracked(() => {
        const goal = draft.kind === 'transfer' ? this.ledger()?.goals?.find(({ id }) => id === goalId) : undefined;

        if (goal) {
          const source = this.activeAccounts().find(
            ({ id, currency }) => id !== goal.accountId && currency === goal.currency,
          );

          return { ...draft, accountId: source?.id ?? '', destinationId: goal.accountId, goalId };
        }

        return this.nextDraft(draft);
      });
    }

    const { movement, category } = original;

    return {
      kind: movement.kind,
      accountId: movement.accountId,
      destinationId: movement.kind === 'transfer' ? movement.destinationId : '',
      goalId: movement.kind === 'transfer' ? (movement.goalId ?? '') : '',
      amount: formatMoney(movement.amountMinor, code),
      date: movement.date,
      category: category ?? '',
      note: movement.note,
    };
  }

  private validate(draft: MovementDraft, merchantId?: string): MovementInput | undefined {
    const account = this.source();
    const original = this.original()?.movement;
    const validSource = account && (!account.archived || account.id === original?.accountId);
    const validDestination = !this.transfer() || this.validDestination(draft.destinationId);

    this.amountError.set('');
    this.sourceError.set(validSource ? '' : $localize`:@@personalInvalidSource:Select an active source account.`);
    this.destinationError.set(
      validDestination
        ? ''
        : $localize`:@@personalInvalidDestination:Select a different active account in the same currency.`,
    );

    if (!validSource || !validDestination) {
      return;
    }

    let amountMinor: string;

    try {
      amountMinor = positiveMinor.parse(parseMoney(draft.amount.trim(), account.currency));
    } catch {
      this.amountError.set($localize`:@@personalInvalidAmount:Enter a positive amount for this currency.`);

      return;
    }

    const movement = this.readMovement(draft, amountMinor, merchantId);

    if (!movement) {
      return;
    }

    this.dateError.set(movement.success ? '' : $localize`:@@personalInvalidDate:Enter a valid date.`);

    return movement.data;
  }

  private readMovement(draft: MovementDraft, amountMinor: string, merchantId?: string) {
    const items = this.expense() ? this.itemEditor()?.read(amountMinor) : undefined;

    if (items === null) {
      return;
    }

    const previous = this.original()?.movement;
    const retained = !this.merchantEligible() && previous?.kind === 'expense' ? previous.merchantId : undefined;

    return movementInput.safeParse({
      accountId: draft.accountId,
      kind: draft.kind,
      amountMinor,
      date: draft.date,
      note: draft.note,
      ...(items && { items }),
      ...(this.expense() && (merchantId ?? retained) && { merchantId: merchantId ?? retained }),
      ...(this.transfer() && { destinationId: draft.destinationId, ...(draft.goalId && { goalId: draft.goalId }) }),
    });
  }

  private validDestination(id: string): boolean {
    const destination = this.destinations().find((candidate) => candidate.id === id);

    return destination !== undefined && (!destination.archived || !this.archivedDestination(id));
  }

  private changesToMovement(original: Movement, next: MovementInput, category: string) {
    const { movement } = original;

    return {
      ...(next.amountMinor !== movement.amountMinor && { amountMinor: next.amountMinor }),
      ...(next.date !== movement.date && { date: next.date }),
      ...(next.accountId !== movement.accountId && { accountId: next.accountId }),
      ...(next.note !== movement.note && { note: next.note }),
      ...(next.kind === 'transfer' &&
        movement.kind === 'transfer' &&
        next.destinationId !== movement.destinationId && { destinationId: next.destinationId }),
      ...(next.kind === 'transfer' &&
        movement.kind === 'transfer' &&
        next.goalId !== movement.goalId && { goalId: next.goalId ?? null }),
      ...this.expenseChanges(movement, next),
      ...(category !== (original.category ?? '') && { category: category || null }),
    };
  }

  private expenseChanges(movement: MovementInput, next: MovementInput) {
    if (next.kind !== 'expense' || movement.kind !== 'expense') {
      return {};
    }

    const merchantChanged = merchantWritesEnabled && next.merchantId !== movement.merchantId;

    return {
      ...(JSON.stringify(next.items) !== JSON.stringify(movement.items) && { items: next.items ?? null }),
      ...(merchantChanged ? { merchantId: next.merchantId ?? null } : {}),
    };
  }

  private readonly focusAfterAdd = afterRenderEffect({
    write: () => {
      if (!this.focusNewEntry()) {
        return;
      }

      const control = this.kindInput() ?? this.heading();

      control?.nativeElement.focus();
      this.focusNewEntry.set(false);
    },
  });

  private readonly focusHeading = afterNextRender(() => {
    if (this.original()) {
      this.heading()?.nativeElement.focus();
    }
  });
}
