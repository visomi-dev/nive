import { Location, NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  input,
  computed,
  ElementRef,
  inject,
  linkedSignal,
  untracked,
  model,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { MoreOptions } from '@nive/web-angular/shared/more-options/more-options';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { Router, RouterLink } from '@angular/router';
import {
  budgetLinePeriod,
  forHousehold,
  ledgerMovement,
  ledgerMovementCapacity,
  listMovements,
  markHouseholdWithdrawal,
  movementKind,
  movementReportKind,
  type FinanceOperation,
  type Ledger,
  type MovementInput,
} from '@nive/finance';
import { Alert, Button, Heading, Link, LinkButton, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Navigation } from '@nive/web-angular/shared/navigation';

import type { NewExpenseMerchant } from '../../merchants/merchant-view';
import { injectFinanceSaveFeedback } from '../../finance-save-notice';
import { VaultWorkspace } from '../../../db/vault-workspace';
import { PersonalActivityDisclosure } from '../activity/personal-activity-disclosure';
import { PersonalActivityPanel } from '../activity/personal-activity-panel';
import { PersonalActivityState } from '../activity/personal-activity-state';
import { type CommitLedgerChange, LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerConfirmation } from '../ledger-confirmation';
import { LedgerStore } from '../ledger-store';
import { LedgerDay } from '../ledger-day';
import {
  formatLedgerDate,
  LedgerDate,
  ledgerDayFormatter,
  LedgerMoney,
  movementName,
  sourceText,
  ledgerCurrencyDisplay,
} from '../ledger-view';
import { MovementHistory } from '../movement-history/movement-history';
import { LocalImport } from '../local-import/local-import';
import { PeriodControl } from '../../../shared/period-control/period-control';
import { personalMonthChoices } from '../personal-period';
import { WorkspaceBackLink } from '../../../shared/workspace-back-link';
import { topicRoute } from '../personal-route';
import { PersonalState } from '../personal-state';
import { ExpenseItemsDetail } from '../../../shared/expense-items/expense-items-detail';

import { MovementEditor } from './movement-editor';
import { MovementRow } from './movement-row/movement-row';
import { movementFacts } from './movement-facts';
import { MovementFilters, type MovementSelection } from './movement-filters';

type Movement = Ledger['movements'][number];
const movementStep = 50;

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  selector: 'app-personal-movements',
  imports: [
    ActionRow,
    MoreOptions,
    WelcomeArt,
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
    ExpenseItemsDetail,
    MovementFilters,
    PeriodControl,
    MovementRow,
    MovementHistory,
    PersonalActivityDisclosure,
    PersonalActivityPanel,
    Text,
  ],
  templateUrl: './movements.html',
})
export class Movements {
  private readonly store = inject(LedgerStore);
  private readonly locale = inject(LOCALE_ID);
  private readonly today = inject(LedgerDay).today;
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly navigation = inject(Navigation);
  private readonly state = inject(PersonalState, { optional: true });

  private readonly confirmation = viewChild.required(LedgerConfirmation);

  private readonly shownCount = linkedSignal({
    source: () => ({ filters: this.filters(), rows: this.displayRows() }),
    computation: ({ filters, rows }, previous): number => {
      if (previous?.source.filters !== filters) {
        return movementStep;
      }

      // Keep the visible tail when a newly synced movement sorts ahead of it.
      const shown = new Set(previous.source.rows.slice(0, previous.value).map(({ id }) => id));
      let count = rows.length;

      while (count > previous.value && !shown.has(rows[count - 1].id)) {
        count--;
      }

      return Math.max(previous.value, count);
    },
  });

  readonly month = model('');

  protected readonly currentMonth = computed(() => this.state?.month() ?? this.month());

  protected readonly selection = this.state?.selection ?? signal<MovementSelection>({});

  private readonly filters = computed(() => ({ ...this.selection(), month: this.currentMonth() || undefined }));

  protected readonly navigationRow = linkedSignal({
    source: () => ({ navigation: this.navigation.fragmentFocus(), view: this.id(), filters: this.filters() }),
    computation: ({ navigation, view, filters }, previous): { id: string } | null => {
      if (view || (previous?.source.navigation === navigation && previous.source.filters !== filters)) {
        return null;
      }

      const id = navigation.fragment ?? this.openedRow?.id ?? this.addedRow;

      return id ? { id } : null;
    },
  });

  protected readonly ledger = this.store.ledger;

  protected readonly rowsInView = computed(() => {
    const ledger = this.ledger();

    if (!ledger) {
      return [];
    }

    const entries = listMovements(ledger, this.filters());

    return entries.reverse().sort((a, b) => b.movement.date.localeCompare(a.movement.date));
  });

  private readonly displayRows = computed(() => {
    const rows = this.rowsInView();
    const requested = this.navigationRow();

    if (!requested || rows.some(({ id }) => id === requested.id)) {
      return rows;
    }

    // A saved movement can move outside the active filters after changing its date or category.
    const entry = this.ledger()?.movements.find(({ id }) => id === requested.id);

    if (!entry) {
      return rows;
    }

    const index = rows.findIndex(({ movement }) => movement.date <= entry.movement.date);

    return index === -1 ? [...rows, entry] : [...rows.slice(0, index), entry, ...rows.slice(index)];
  });

  protected readonly focus = signal<string | null>(null);

  private readonly visibleCount = computed(() => {
    const id = this.focus() ?? this.navigationRow()?.id;
    const index = id ? this.displayRows().findIndex((entry) => entry.id === id) : -1;

    return Math.max(this.shownCount(), Math.ceil((index + 1) / movementStep) * movementStep);
  });

  private readonly saveFeedback = injectFinanceSaveFeedback('personal', () => Boolean(this.ledger()));
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly rows = viewChildren<unknown, ElementRef<HTMLElement>>('row', { read: ElementRef });
  private readonly moreButton = viewChild<ElementRef<HTMLButtonElement>>('moreButton');
  private readonly allMonths = $localize`:@@personalAllMonths:All months`;
  private readonly dayLabel = ledgerDayFormatter(this.locale, 'long');

  private openedRow: { id: string; top: number } | undefined;
  private addedRow: string | undefined;
  private focusedNavigationRow: { id: string } | null = null;

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly changes = inject(LedgerChanges);
  protected readonly activity = inject(PersonalActivityState, { optional: true });

  protected readonly localImport = viewChild(LocalImport);

  protected readonly imported = signal<{ accounts: boolean; budgets: boolean } | null>(null);
  protected readonly editing = signal<Movement | null>(null);
  protected readonly error = signal('');
  protected readonly saved = signal<FinanceOperation['kind'] | null>(null);
  protected readonly filtersOpen = signal(false);

  protected readonly route = topicRoute();
  protected readonly id = this.route.id;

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

  protected readonly months = computed(() => {
    const ledger = this.ledger();

    return [
      { value: '', label: this.allMonths, total: '' },
      ...(ledger ? personalMonthChoices(ledger, this.locale) : []),
    ];
  });
  protected readonly monthLabel = computed(() =>
    this.currentMonth() ? formatLedgerDate(this.currentMonth(), this.locale, true) : this.allMonths,
  );
  protected readonly monthIndex = computed(() =>
    Math.max(
      0,
      this.months().findIndex(({ value }) => value === this.currentMonth()),
    ),
  );
  protected readonly householdMonth = computed(() => this.currentMonth() || this.today().slice(0, 7));
  protected readonly householdSpending = computed(() => {
    const ledger = this.ledger();

    return ledger ? forHousehold(ledger, this.householdMonth()) : undefined;
  });
  protected readonly viewKey = computed(() => [this.id(), this.action()].join('/'));
  protected readonly goalId = computed(() => this.navigation.fragmentFocus().fragment ?? '');
  protected readonly addKind = computed<MovementInput['kind'] | null>(() => {
    const action = this.action();

    return action === 'income' || action === 'expense' || action === 'transfer' ? action : null;
  });
  protected readonly capacity = computed(() => ledgerMovementCapacity(this.ledger()?.movements.length ?? 0));
  protected readonly accounts = computed(() => new Map(this.ledger()?.accounts.map((entry) => [entry.id, entry])));
  protected readonly visibleRows = computed(() => this.displayRows().slice(0, this.visibleCount()));
  protected readonly currencyDisplay = computed(() => ledgerCurrencyDisplay(this.ledger()));
  protected readonly canWrite = computed(() => this.workspace.canWriteObject() && !this.changes.busy());
  protected readonly filtered = computed(() => Object.values(this.selection()).some(Boolean));
  protected readonly goals = computed(() => new Map(this.ledger()?.goals?.map((goal) => [goal.id, goal.name])));
  protected readonly dayGroups = computed(() => {
    const days = new Map<string, Movement[]>();

    for (const entry of this.visibleRows()) {
      const date = entry.movement.date;
      const group = days.get(date) ?? [];

      group.push(entry);
      days.set(date, group);
    }

    return days;
  });
  protected readonly hasMore = computed(() => this.visibleCount() < this.displayRows().length);
  protected readonly detailHref = computed(() => {
    this.navigation.fragmentFocus();

    const url = this.router.createUrlTree(['/personal/movements/detail'], { queryParamsHandling: 'preserve' });

    return this.location.prepareExternalUrl(this.router.serializeUrl(url));
  });

  protected readonly saving = this.changes.busy;
  protected readonly kinds = ['expense', 'income', 'transfer'] as const;
  protected readonly movementName = movementName;
  protected readonly sourceText = sourceText;
  protected readonly movementKind = movementKind;
  protected readonly movementReportKind = movementReportKind;

  readonly embedded = input(false);

  protected stepMonth(direction: -1 | 1): void {
    const choice = this.months()[this.monthIndex() - direction];

    if (choice) {
      this.setMonth(choice.value);
    }
  }

  protected dayName(day: string): string {
    return this.dayLabel.format(new Date(`${day}T00:00:00Z`));
  }

  protected shareWithHousehold({ id, movement, voided, householdLink }: Movement): void {
    if (movement.kind === 'expense' && !voided && !householdLink) {
      void this.router.navigate(['/household/expenses/copy'], { fragment: id });
    }
  }

  protected async markWithdrawal(entry: Movement): Promise<void> {
    if (!this.canWrite()) {
      return;
    }

    this.error.set('');

    const feedback = this.saveFeedback();

    try {
      await this.confirmation().request(
        {
          title: $localize`:@@personalHouseholdWithdrawalTitle:Mark as a household transfer?`,
          description: $localize`:@@personalHouseholdWithdrawalHelp:Your balance stays the same. This movement counts as a transfer.`,
          lines: [],
          action: $localize`:@@personalHouseholdWithdrawalAction:Mark household withdrawal`,
        },
        async () => {
          await this.store.update(
            (ledger) => markHouseholdWithdrawal(ledger, entry.id),
            undefined,
            undefined,
            feedback.beforeWrite,
          );

          return { ledger: this.store.ledger()!, revision: this.store.revision()! };
        },
      );

      this.focus.set(entry.id);
    } catch (error) {
      feedback.reportFailure(() => this.error.set(ledgerChangeError(error)));
    }
  }

  protected focusTitle(): void {
    this.heading()?.nativeElement.focus();
  }

  protected clearFilters(): void {
    this.selection.set({});
    this.setMonth('');
    this.focusTitle();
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

  protected followRow(event: MouseEvent, id: string): void {
    if (
      !(event.currentTarget instanceof HTMLElement) ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }

    event.preventDefault();
    this.openedRow = { id, top: event.currentTarget.getBoundingClientRect().top };
    this.openDetail(id);
  }

  protected showMore(focus: boolean): void {
    const count = this.visibleCount();
    const next = this.displayRows()[count];

    if (!next) {
      return;
    }

    this.shownCount.set(count + movementStep);

    if (focus) {
      this.focus.set(next.id);
    }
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

  protected readonly save = async (operation: FinanceOperation, newMerchant?: NewExpenseMerchant): Promise<boolean> => {
    if (!this.canWrite()) {
      return false;
    }

    this.error.set('');
    this.saved.set(null);

    const feedback = this.saveFeedback();

    try {
      const result = await this.changes.save(
        operation,
        (before, after, commit) => this.confirm(operation, before, after, commit),
        feedback.beforeWrite,
        newMerchant,
      );

      this.saved.set(result ? operation.kind : null);

      if (result && this.route.routed && operation.kind === 'add_transaction' && operation.movementId) {
        this.addedRow = operation.movementId;

        if (!this.id()) {
          this.navigationRow.set({ id: this.addedRow });
        }
      }

      return Boolean(result);
    } catch (error) {
      feedback.reportFailure(() => this.error.set(ledgerChangeError(error)));

      return false;
    }
  };

  private openDetail(id: string): void {
    void this.router.navigate(['/personal/movements/detail'], { fragment: id, queryParamsHandling: 'preserve' });
  }

  private confirm(operation: FinanceOperation, before: Ledger, after: Ledger, commit: CommitLedgerChange) {
    if (operation.kind !== 'void_transaction' && operation.kind !== 'edit_transaction') {
      return Promise.resolve(null);
    }

    const entry = ledgerMovement(before, operation.movementId);
    const facts = movementFacts(before, entry, this.locale, { display: 'code' });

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

    const edited = movementFacts(after, ledgerMovement(after, entry.id), this.locale, { display: 'code' });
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

  private readonly observeMore = afterRenderEffect({
    write: (onCleanup) => {
      const button = this.moreButton()?.nativeElement;
      const count = this.visibleCount();
      const Observer = button?.ownerDocument.defaultView?.IntersectionObserver;

      if (!button || !Observer) {
        return;
      }

      const observer = new Observer(
        ([entry]) => {
          if (
            entry?.intersectionRatio === 1 &&
            button.isConnected &&
            this.visibleCount() === count &&
            button.ownerDocument.activeElement !== button
          ) {
            this.showMore(false);
          }
        },
        { rootMargin: '0px 0px -72px', threshold: 1 },
      );

      observer.observe(button);

      onCleanup(() => observer.disconnect());
    },
  });

  private readonly focusRow = afterRenderEffect({
    mixedReadWrite: () => {
      const focus = this.focus();
      const request = this.navigationRow();
      const id = focus ?? (request === this.focusedNavigationRow ? undefined : request?.id);

      if (!id) {
        return;
      }

      const row = this.rows().find(({ nativeElement }) => nativeElement.id === id)?.nativeElement;

      if (!row) {
        if (focus) {
          this.heading()?.nativeElement.focus();
          this.focus.set(null);
        }

        return;
      }

      const opened = this.openedRow;

      if (opened?.id === id) {
        const delta = row.getBoundingClientRect().top - opened.top;
        const scroll = row.closest('[data-slot="page-scroll"]') ?? row.ownerDocument.scrollingElement;

        row.focus({ preventScroll: true });
        scroll?.scrollBy({ top: delta, behavior: 'instant' });
        this.openedRow = undefined;
      } else {
        row.focus();
      }

      if (this.addedRow === id) {
        this.addedRow = undefined;
      }

      this.shownCount.set(this.visibleCount());

      if (focus) {
        this.focus.set(null);
      } else {
        this.focusedNavigationRow = request;
      }
    },
  });
}
