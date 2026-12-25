import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  input,
  computed,
  inject,
  linkedSignal,
  untracked,
  model,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  budgetLinePeriod,
  ledgerMovement,
  ledgerMovementCapacity,
  listMovements,
  markHouseholdWithdrawal,
  movementKind,
  type FinanceOperation,
  type Ledger,
  type MovementInput,
} from '@nive/finance';
import { Alert, Button, Heading, Link, LinkButton, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Navigation } from '@nive/web-angular/shared/navigation';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { PersonalActivityDisclosure } from '../activity/personal-activity-disclosure';
import { PersonalActivityPanel } from '../activity/personal-activity-panel';
import { PersonalActivityState } from '../activity/personal-activity-state';
import { shareMovement } from '../../../household/ledger/household-copy';
import { type CommitLedgerChange, LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerConfirmation } from '../ledger-confirmation';
import { LedgerStore } from '../ledger-store';
import { LedgerDate, LedgerMoney, movementName, sourceText } from '../ledger-view';
import { MovementHistory } from '../movement-history/movement-history';
import { LocalImport } from '../local-import/local-import';
import { PersonalActionRow } from '../personal-action-row';
import { WorkspaceBackLink } from '../../../shared/workspace-back-link';
import { topicRoute } from '../personal-route';
import { PersonalState } from '../personal-state';

import { MovementEditor } from './movement-editor';
import { movementFacts } from './movement-facts';
import { MovementFilters, type MovementSelection } from './movement-filters';

type Movement = Ledger['movements'][number];

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  selector: 'app-personal-movements',
  imports: [
    PersonalActionRow,
    WorkspaceBackLink,
    NavigationHeading,
    Button,
    Alert,
    Link,
    LinkButton,
    LocalImport,
    NgTemplateOutlet,
    RouterLink,
    LedgerDate,
    Heading,
    LedgerConfirmation,
    LedgerMoney,
    MovementEditor,
    MovementFilters,
    MovementHistory,
    PersonalActivityDisclosure,
    PersonalActivityPanel,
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
  private readonly navigation = inject(Navigation);
  private readonly state = inject(PersonalState, { optional: true });

  private readonly confirmation = viewChild.required(LedgerConfirmation);

  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly rows = viewChildren<ElementRef<HTMLElement>>('row');

  protected readonly activity = inject(PersonalActivityState, { optional: true });

  protected readonly imported = signal<{ accounts: boolean; budgets: boolean } | null>(null);
  protected readonly editing = signal<Movement | null>(null);
  protected readonly focus = signal<string | null>(null);
  protected readonly error = signal('');
  protected readonly saved = signal<FinanceOperation['kind'] | null>(null);
  protected readonly filtersOpen = signal(false);

  protected readonly route = topicRoute();
  protected readonly id = this.route.id;
  protected readonly ledger = this.store.ledger;
  protected readonly detail = computed(() => this.ledger()?.movements.find(({ id }) => id === this.id()));

  protected readonly action = this.route.action;

  protected readonly editSnapshot = linkedSignal(() => {
    const id = this.id();

    if (this.action() !== 'edit' || !id) {
      return null;
    }

    const entry = untracked(() => this.detail());

    return entry?.voided ? null : (entry ?? null);
  });

  protected readonly goalId = computed(() => this.navigation.fragmentFocus().fragment ?? '');
  protected readonly viewKey = computed(() => [this.id(), this.action()].join('/'));
  protected readonly addKind = computed<MovementInput['kind'] | null>(() => {
    const action = this.action();

    return action === 'income' || action === 'expense' || action === 'transfer' ? action : null;
  });
  protected readonly capacity = computed(() => ledgerMovementCapacity(this.ledger()?.movements.length ?? 0));
  protected readonly multipleCurrencies = computed(
    () => new Set(this.ledger()?.accounts.map(({ currency }) => currency)).size > 1,
  );

  readonly month = model('');

  protected readonly currentMonth = computed(() => this.state?.month() ?? this.month());
  protected readonly canWrite = computed(() => this.workspace.canWriteObject() && !this.changes.busy());

  protected readonly selection = this.state?.selection ?? signal<MovementSelection>({});

  protected readonly filtered = computed(() => Object.values(this.selection()).some(Boolean));
  protected readonly accounts = computed(() => new Map(this.ledger()?.accounts.map((entry) => [entry.id, entry])));
  protected readonly goals = computed(() => new Map(this.ledger()?.goals?.map((goal) => [goal.id, goal.name])));
  protected readonly rowsInView = computed(() => {
    const ledger = this.ledger();

    if (!ledger) {
      return [];
    }

    const month = this.currentMonth() || undefined;
    const entries = listMovements(ledger, { ...this.selection(), month });

    return entries.reverse().sort((a, b) => b.movement.date.localeCompare(a.movement.date));
  });

  protected readonly saving = this.changes.busy;
  protected readonly kinds = ['expense', 'income', 'transfer'] as const;
  protected readonly movementName = movementName;
  protected readonly sourceText = sourceText;
  protected readonly movementKind = movementKind;

  readonly embedded = input(false);

  protected amountForList(entry: Movement): string {
    return movementKind(entry) === 'expense' ? `-${entry.movement.amountMinor}` : entry.movement.amountMinor;
  }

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
    this.setMonth('');
    this.heading()?.nativeElement.focus();
  }

  protected setMonth(month: string): void {
    this.month.set(month);
    this.state?.month.set(month);
  }

  protected showImportResult({ before, after }: { before: Ledger; after: Ledger }): void {
    const previous = new Set(before.budgets.map((line) => JSON.stringify(line)));
    const added = after.budgets.find((line) => !previous.has(JSON.stringify(line)));

    if (added) {
      this.state?.importedPeriod.set(budgetLinePeriod(added));
    }

    this.imported.set({
      accounts: JSON.stringify(before.accounts) !== JSON.stringify(after.accounts),
      budgets: Boolean(added),
    });
  }

  protected openDetail(id: string): void {
    void this.router.navigate(['/personal/movements/detail'], { fragment: id, queryParamsHandling: 'preserve' });
  }

  protected edit(entry: Movement): void {
    if (this.route.routed) {
      void this.router.navigate(['/personal/movements/edit'], { fragment: entry.id, queryParamsHandling: 'preserve' });

      return;
    }

    this.error.set('');
    this.saved.set(null);
    this.editing.set(entry);
  }

  protected finishEditing(id: string): void {
    if (this.route.routed) {
      this.openDetail(id);

      return;
    }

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
      const id = this.focus() ?? this.navigation.fragmentFocus().fragment;

      if (!id) {
        return;
      }

      const row = this.rows().find(({ nativeElement }) => nativeElement.id === id);

      (row ?? (this.focus() ? this.heading() : undefined))?.nativeElement.focus();
      this.focus.set(null);
    },
  });
}
