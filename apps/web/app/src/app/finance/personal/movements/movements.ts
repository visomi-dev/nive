import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  model,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { Router } from '@angular/router';
import { accountBalances, ledgerMovement, listMovements, type FinanceOperation, type Ledger } from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import type { SharedExpenseDraft } from '../../../household/ledger/shared-expense-draft';
import { Button, Card, Heading, Text } from '../../../ui';
import { LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerConfirmation } from '../ledger-confirmation';
import { LedgerStore } from '../ledger-store';
import { LedgerDate, LedgerMoney, movementName, sourceText } from '../ledger-view';
import { MovementHistory } from '../movement-history/movement-history';

import { MovementEditor } from './movement-editor';
import { movementFacts } from './movement-facts';
import { MovementFilters, type MovementSelection } from './movement-filters';

type Movement = Ledger['movements'][number];

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  selector: 'app-personal-movements',
  imports: [
    Button,
    Card,
    LedgerDate,
    Heading,
    LedgerConfirmation,
    LedgerMoney,
    MovementEditor,
    MovementFilters,
    MovementHistory,
    Text,
  ],
  templateUrl: './movements.html',
})
export class Movements {
  private readonly store = inject(LedgerStore);
  private readonly changes = inject(LedgerChanges);
  private readonly workspace = inject(VaultWorkspace);
  private readonly locale = inject(LOCALE_ID);
  private readonly router = inject(Router);

  private readonly confirmation = viewChild.required(LedgerConfirmation);

  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  private readonly rows = viewChildren<ElementRef<HTMLElement>>('row');

  protected readonly selection = signal<MovementSelection>({});
  protected readonly editing = signal<Movement | null>(null);
  protected readonly focus = signal<string | null>(null);
  protected readonly error = signal('');
  protected readonly saved = signal<FinanceOperation['kind'] | null>(null);

  protected readonly canWrite = computed(() => this.workspace.canWriteObject() && !this.changes.busy());
  protected readonly filtered = computed(() => Object.values(this.selection()).some(Boolean));

  protected readonly ledger = this.store.ledger;
  protected readonly accounts = computed(() => new Map(this.ledger()?.accounts.map((entry) => [entry.id, entry])));

  readonly month = model('');

  protected readonly rowsInView = computed(() => {
    const ledger = this.ledger();

    if (!ledger) {
      return [];
    }

    const month = this.month() || undefined;
    const entries = listMovements(ledger, { ...this.selection(), month });

    return entries.reverse().sort((a, b) => b.movement.date.localeCompare(a.movement.date));
  });
  protected readonly totals = computed(() => {
    const ledger = this.ledger();

    if (!ledger?.accounts.length) {
      return [];
    }

    const month = this.month();
    const opening = month ? ledger.movements.filter(({ movement }) => movement.date.slice(0, 7) < month) : [];
    const through = month
      ? ledger.movements.filter(({ movement }) => movement.date.slice(0, 7) <= month)
      : ledger.movements;
    const openingBalances = accountBalances({ ...ledger, movements: opening });
    const endingBalances = accountBalances({ ...ledger, movements: through });
    const accounts = ledger.accounts.map((account) => ({ ...account, openingMinor: '0' }));
    const matched = this.filtered() ? accountBalances({ ...ledger, accounts, movements: this.rowsInView() }) : [];
    const selectedAccount = this.selection().accountId;

    return endingBalances
      .map((account, index) => ({
        ...account,
        opening: openingBalances[index].balanceMinor,
        change: (BigInt(account.balanceMinor) - BigInt(openingBalances[index].balanceMinor)).toString(),
        matched: matched[index]?.balanceMinor,
      }))
      .filter(({ id }) => !selectedAccount || id === selectedAccount);
  });

  protected readonly movementName = movementName;
  protected readonly sourceText = sourceText;

  protected shareWithHousehold({ movement, voided }: Movement): void {
    const source = this.accounts().get(movement.accountId);

    if (movement.kind !== 'expense' || voided || !source) {
      return;
    }

    const sharedExpense: SharedExpenseDraft = {
      date: movement.date,
      amount: { minor: movement.amountMinor, currency: source.currency },
      note: movement.note,
    };

    // Angular copies enumerable navigation state into browser history.
    const state = Object.defineProperty({}, 'sharedExpense', { value: sharedExpense, configurable: true });

    void this.router.navigate(['/household'], { state });
  }

  protected edit(entry: Movement): void {
    this.error.set('');
    this.saved.set(null);
    this.editing.set(entry);
  }

  protected finishEditing(id: string): void {
    this.editing.set(null);
    this.focus.set(id);
  }

  protected async voidMovement(id: string): Promise<void> {
    const saved = await this.save({ kind: 'void_transaction', movementId: id });

    if (saved) {
      this.focus.set(id);
    }
  }

  protected readonly save = async (operation: FinanceOperation): Promise<boolean> => {
    if (!this.canWrite()) {
      return false;
    }

    this.error.set('');
    this.saved.set(null);

    try {
      const result = await this.changes.save(operation, (before, after) => this.confirm(operation, before, after));

      this.saved.set(result ? operation.kind : null);

      return Boolean(result);
    } catch (error) {
      this.error.set(ledgerChangeError(error));

      return false;
    }
  };

  private confirm(operation: FinanceOperation, before: Ledger, after: Ledger): Promise<boolean> {
    if (operation.kind !== 'void_transaction' && operation.kind !== 'edit_transaction') {
      return Promise.resolve(false);
    }

    const entry = ledgerMovement(before, operation.movementId);
    const facts = movementFacts(before.accounts, entry, this.locale);

    if (operation.kind === 'void_transaction') {
      return this.confirmation().request({
        title: $localize`:@@personalVoidTitle:Void movement?`,
        description: $localize`:@@personalVoidDescription:The movement stays in the ledger. Its effect on balances, totals and budgets is reversed.`,
        lines: facts.map(({ label, value }) => $localize`:@@personalConfirmFact:${label}:label:: ${value}:value:`),
        destructive: true,
        action: $localize`:@@personalVoidAction:Void movement`,
      });
    }

    const edited = movementFacts(after.accounts, ledgerMovement(after, entry.id), this.locale);
    const lines = facts.flatMap(({ label, value }, index) =>
      value === edited[index].value
        ? []
        : [$localize`:@@personalConfirmDifference:${label}:label:: ${value}:before: → ${edited[index].value}:after:`],
    );
    const [kind, account, , amount, date] = facts;

    return this.confirmation().request({
      title: $localize`:@@personalConfirmEdit:Confirm movement edit`,
      description: $localize`:@@personalConfirmEditIdentity:${kind.value}:kind: · ${date.value}:date: · ${account.value}:account: · ${amount.value}:amount:`,
      lines,
      action: $localize`:@@personalSaveMovementChanges:Save changes`,
    });
  }

  private readonly focusRow = afterRenderEffect({
    write: () => {
      const id = this.focus();

      if (!id) {
        return;
      }

      const row = this.rows().find(({ nativeElement }) => nativeElement.id === id);

      (row ?? this.heading()).nativeElement.focus();
      this.focus.set(null);
    },
  });
}
