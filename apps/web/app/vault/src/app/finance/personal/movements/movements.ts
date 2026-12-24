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
import {
  ledgerMovement,
  listMovements,
  markHouseholdWithdrawal,
  movementBalances,
  movementKind,
  type FinanceOperation,
  type Ledger,
} from '@nive/finance';
import { Button, Card, Heading, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { activityMovementKey } from '../../../db/personal-activity';
import { shareMovement } from '../../../household/ledger/household-copy';
import { PersonalActivityDisclosure } from '../activity/personal-activity-disclosure';
import { PersonalActivityState } from '../activity/personal-activity-state';
import { type CommitLedgerChange, LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerConfirmation } from '../ledger-confirmation';
import { LedgerStore } from '../ledger-store';
import { activityDeviceLabel, LedgerDate, LedgerMoney, movementName, sourceText } from '../ledger-view';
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
    NavigationHeading,
    Button,
    Card,
    LedgerDate,
    Heading,
    LedgerConfirmation,
    LedgerMoney,
    MovementEditor,
    MovementFilters,
    MovementHistory,
    PersonalActivityDisclosure,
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
  private readonly activity = inject(PersonalActivityState);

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
  protected readonly goals = computed(() => new Map(this.ledger()?.goals?.map((goal) => [goal.id, goal.name])));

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

    return ledger ? movementBalances(ledger, { ...this.selection(), month: this.month() || undefined }) : [];
  });
  protected readonly authors = computed(() => this.activity.history()?.authors);

  protected readonly activityKey = activityMovementKey;
  protected readonly deviceLabel = activityDeviceLabel;
  protected readonly movementName = movementName;
  protected readonly sourceText = sourceText;
  protected readonly movementKind = movementKind;

  protected shareWithHousehold({ id, movement, voided, householdLink }: Movement): void {
    if (movement.kind === 'expense' && !voided && !householdLink) {
      void this.router.navigate(['/household'], { info: { [shareMovement]: id } });
    }
  }

  protected async markWithdrawal(entry: Movement): Promise<void> {
    if (!this.canWrite()) {
      return;
    }

    this.error.set('');

    try {
      await this.confirmation().request(
        {
          title: $localize`:@@personalHouseholdWithdrawalTitle:Mark as a household transfer?`,
          description: $localize`:@@personalHouseholdWithdrawalHelp:Your balance stays the same. This movement counts as a transfer.`,
          lines: [],
          action: $localize`:@@personalHouseholdWithdrawalAction:Mark household withdrawal`,
        },
        async () => {
          await this.store.update((ledger) => markHouseholdWithdrawal(ledger, entry.id));

          return { ledger: this.store.ledger()!, revision: this.store.revision()! };
        },
      );

      this.focus.set(entry.id);
    } catch (error) {
      this.error.set(ledgerChangeError(error));
    }
  }

  protected clearFilters(): void {
    this.selection.set({});
    this.month.set('');
    this.heading().nativeElement.focus();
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
      const result = await this.changes.save(operation, (before, after, commit) =>
        this.confirm(operation, before, after, commit),
      );

      this.saved.set(result ? operation.kind : null);

      return Boolean(result);
    } catch (error) {
      this.error.set(ledgerChangeError(error));

      return false;
    }
  };

  private confirm(operation: FinanceOperation, before: Ledger, after: Ledger, commit: CommitLedgerChange) {
    if (operation.kind !== 'void_transaction' && operation.kind !== 'edit_transaction') {
      return Promise.resolve(null);
    }

    const entry = ledgerMovement(before, operation.movementId);
    const facts = movementFacts(before, entry, this.locale);

    if (operation.kind === 'void_transaction') {
      return this.confirmation().request(
        {
          title: $localize`:@@personalVoidTitle:Void movement?`,
          description: $localize`:@@personalVoidDescription:You’ll still see the transaction in the list. It will no longer count toward balances, totals or budgets.`,
          lines: facts.map(({ label, value }) => $localize`:@@personalConfirmFact:${label}:label:: ${value}:value:`),
          destructive: true,
          action: $localize`:@@personalVoidAction:Void movement`,
        },
        commit,
      );
    }

    const edited = movementFacts(after, ledgerMovement(after, entry.id), this.locale);
    const lines = facts.flatMap(({ label, value, referenceId }, index) =>
      (referenceId ?? value) === (edited[index].referenceId ?? edited[index].value)
        ? []
        : [$localize`:@@personalConfirmDifference:${label}:label:: ${value}:before: → ${edited[index].value}:after:`],
    );
    const [kind, account, , amount, date] = facts;

    return this.confirmation().request(
      {
        title: $localize`:@@personalConfirmEdit:Confirm movement edit`,
        description: $localize`:@@personalConfirmEditIdentity:${kind.value}:kind: · ${date.value}:date: · ${account.value}:account: · ${amount.value}:amount:`,
        lines,
        action: $localize`:@@personalSaveMovementChanges:Save changes`,
      },
      commit,
    );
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
