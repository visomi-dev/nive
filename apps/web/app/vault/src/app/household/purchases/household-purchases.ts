import { NgTemplateOutlet } from '@angular/common';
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
  viewChild,
  viewChildren,
  type ElementRef,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  budgetPeriodContaining,
  formatMoney,
  expenseItemHistory,
  itemHistoryStart,
  localCalendarDate,
  nextBudgetPeriod,
  parseMoney,
  previousBudgetPeriod,
} from '@nive/finance';
import {
  changeHouseholdLedger,
  householdGroups,
  householdAccounts,
  householdPurchasePlan,
  householdUsesPurchaseFields,
  householdMonthSchema,
  HouseholdCapacityError,
  HouseholdStorageLimit,
  maxHouseholdPlanItems,
  maxHouseholdPurchases,
  maxPurchaseItems,
  maxPurchaseItemNameLength,
  purchaseEstimate,
  purchaseItemEstimate,
  type HouseholdLedger,
  type HouseholdPurchaseChange,
  type PlannedPurchase,
  type PurchaseItem,
} from '@nive/household';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { ActionRow, actionRowIcons } from '@nive/web-angular/shared/action-row/action-row';
import { MoreOptions } from '@nive/web-angular/shared/more-options/more-options';
import { Button, Field, Heading, Input, Link, Select, Text } from '@nive/web-angular/ui';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';

import { injectFinanceSaveFeedback } from '../../finance/finance-save-notice';
import { HouseholdSaveDeferred } from '../../db/vault-contracts';
import { isSyncConflict } from '../../db/vault-sync-conflict';
import { LedgerDate, LedgerMoney } from '../../finance/personal/ledger-view';
import { ItemIdentityFields } from '../../shared/item-identity-fields/item-identity-fields';
import { PeriodControl } from '../../shared/period-control/period-control';
import { WorkspaceBackLink } from '../../shared/workspace-back-link';
import { householdEntryValidationError } from '../ledger/household-entry-form';
import { HouseholdAccountPicker } from '../account-picker/account-picker';
import { HouseholdExpenseAccount } from '../expense-account/expense-account';
import { HouseholdStore } from '../household-store';
import { householdCapacityFull, householdStorageLimitMessage } from '../ledger/household-capacity-message';

import { HouseholdChecklist } from './household-checklist';

type Editor = {
  kind: 'purchase' | 'item' | 'record' | 'repeat' | 'delete';
  id: string;
  purchase?: PlannedPurchase;
  item?: PurchaseItem;
};

type ChecklistPosition = { replacementId?: string; top: number; scroll: Element | null };

function field(data: FormData, name: string): string {
  return String(data.get(name) ?? '').trim();
}

function optionalField(data: FormData, name: string): string | undefined {
  return field(data, name) || undefined;
}

const purchaseDetails = (purchase: PlannedPurchase | undefined) =>
  purchase && {
    ...purchase,
    items: purchase.items.map((item) => ({ ...item, done: false })),
  };

@Component({
  selector: 'app-household-purchases',
  imports: [
    ActionRow,
    MoreOptions,
    NgTemplateOutlet,
    RouterLink,
    NavigationHeading,
    WorkspaceBackLink,
    Button,
    Field,
    Heading,
    Input,
    Link,
    Select,
    Text,
    LedgerDate,
    LedgerMoney,
    ItemIdentityFields,
    PeriodControl,
    WelcomeArt,
    HouseholdExpenseAccount,
    HouseholdAccountPicker,
  ],
  templateUrl: './household-purchases.html',
  styleUrl: './household-purchases.css',
})
export class HouseholdPurchases {
  private readonly locale = inject(LOCALE_ID);
  private readonly router = inject(Router);
  private readonly checklist = inject(HouseholdChecklist);

  readonly screen = input.required<string>();
  readonly fragment = input<string | null>(null);
  private readonly page = computed(() => this.screen() + (this.fragment() ?? ''));

  private readonly focus = linkedSignal({
    source: this.page,
    computation: (): 'heading' | 'editor' | ChecklistPosition | null => null,
  });

  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('heading');
  private readonly editorHeading = viewChild<ElementRef<HTMLHeadingElement>>('editorHeading');
  private readonly tickButtons = viewChildren<ElementRef<HTMLButtonElement>>('tickButton');
  private readonly addItemButton = viewChild<ElementRef<HTMLButtonElement>>('addItemButton');
  private readonly recordButton = viewChild<ElementRef<HTMLButtonElement>>('recordButton');

  protected readonly store = inject(HouseholdStore);
  private readonly saveFeedback = injectFinanceSaveFeedback('household', () => Boolean(this.store.ledger()));

  protected readonly editor = linkedSignal({
    source: this.page,
    computation: (): Editor | null => null,
  });
  protected readonly error = linkedSignal({ source: this.page, computation: () => '' });
  protected readonly notice = linkedSignal({ source: this.page, computation: () => '' });
  protected readonly saving = signal(false);
  protected readonly itemName = linkedSignal(() => this.editor()?.item?.name ?? '');
  protected readonly typedPrice = linkedSignal(() => this.amount(this.editor()?.item?.unitPriceMinor));

  readonly ledger = input.required<HouseholdLedger>();

  protected readonly selected = computed(() =>
    this.ledger().plannedPurchases?.find(({ id }) => id === this.fragment()),
  );
  protected readonly tickPending = computed(() =>
    Boolean(this.selected() && this.checklist.isPending(this.selected()!)),
  );
  protected readonly canSave = computed(() => !this.saving() && this.store.canSave());
  protected readonly accountLabels = computed(() => householdAccounts(this.ledger()));
  protected readonly groups = computed(() => householdGroups(this.ledger()));
  protected readonly needsAssistantUpdate = computed(() => !householdUsesPurchaseFields(this.ledger()));
  protected readonly currency = computed(() => this.ledger().currency);

  readonly day = model.required<string>();

  protected readonly period = computed(() => budgetPeriodContaining('biweekly', this.day()));
  protected readonly previousDisabled = computed(() => this.period().start === '0000-01-01');
  protected readonly nextDisabled = computed(() => this.period().end === '9999-12-31');
  protected readonly plan = computed(() => householdPurchasePlan(this.ledger(), this.day()));
  protected readonly recorded = computed(() =>
    this.plan().purchases.some(({ actualMinor }) => actualMinor !== undefined),
  );
  protected readonly purchaseSections = computed(() => {
    const { purchases } = this.plan();

    return [
      {
        id: 'to-buy',
        title: $localize`:@@householdShoppingToBuy:To buy`,
        rows: purchases.filter(({ archived, expenseId }) => !archived && !expenseId),
      },
      {
        id: 'bought',
        title: $localize`:@@householdShoppingBought:Bought`,
        rows: purchases.filter(({ expenseId }) => Boolean(expenseId)),
      },
      {
        id: 'archived',
        title: $localize`:@@householdPurchaseArchived:Archived`,
        rows: purchases.filter(({ archived, expenseId }) => archived && !expenseId),
      },
    ];
  });
  protected readonly range = computed(() => {
    const { start, end } = this.period();
    const locale = this.locale === 'es' ? 'es-MX' : this.locale;
    const range = new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'long',
      ...(start.slice(0, 4) !== localCalendarDate().slice(0, 4) && { year: 'numeric' }),
      timeZone: 'UTC',
    }).formatRange(new Date(`${start}T00:00:00Z`), new Date(`${end}T00:00:00Z`));

    return locale.startsWith('es') ? range.replace('–', ' al ') : range;
  });
  protected readonly actual = computed(() => {
    const expense = this.selected()?.expenseId;

    return expense ? this.ledger().expenses.find(({ id, voided }) => expense === id && !voided) : undefined;
  });
  protected readonly defaultDate = computed(() => {
    const today = localCalendarDate();
    const { start, end } = this.period();

    return today >= start && today <= end ? today : start;
  });
  protected readonly items = computed(() => {
    const purchase = this.selected();

    return purchase ? this.checklist.items(purchase) : [];
  });
  protected readonly toBuy = computed(() => this.items().filter(({ done }) => !done));
  protected readonly inCart = computed(() => this.items().filter(({ done }) => done));
  protected readonly suggestedPrice = computed(() => {
    if (!this.itemName().trim() || this.typedPrice().trim()) {
      return undefined;
    }

    const today = localCalendarDate();

    return expenseItemHistory(this.ledger().expenses, this.itemName(), itemHistoryStart(today), today)?.unitPriceMinor;
  });

  protected readonly previousLabel = $localize`:@@householdPreviousHalf:Previous half-month`;
  protected readonly nextLabel = $localize`:@@householdNextHalf:Next half-month`;
  protected readonly itemLimit = maxPurchaseItems;
  protected readonly itemNameLimit = maxPurchaseItemNameLength;
  protected readonly cancelled = $localize`:@@householdCancel:Cancel`;
  protected readonly checkedLabel = $localize`:@@householdItemChecked:Checked`;
  protected readonly icons = actionRowIcons;

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly uploadPending = input(false, { alias: 'upload-pending' });

  focusHeading(): void {
    this.heading()?.nativeElement.focus();
  }

  protected movePeriod(direction: -1 | 1): void {
    if (direction < 0 ? this.previousDisabled() : this.nextDisabled()) {
      return;
    }

    const period = direction < 0 ? previousBudgetPeriod(this.period()) : nextBudgetPeriod(this.period());

    if (!householdMonthSchema.safeParse(period.start.slice(0, 7)).success) {
      return;
    }

    this.day.set(period.start);
    this.editor.set(null);
    this.error.set('');
  }

  protected checkedCount(purchase: PlannedPurchase): number {
    return this.checklist.items(purchase).filter(({ done }) => done).length;
  }

  protected editItemLabel(item: PurchaseItem): string {
    return $localize`:@@householdEditPurchaseItem:Edit ${item.name}:ITEM:`;
  }

  protected edit(kind: Editor['kind'], purchase?: PlannedPurchase, item?: PurchaseItem): void {
    this.editor.set({ kind, id: item?.id ?? crypto.randomUUID(), purchase, item });
    this.error.set('');
    this.notice.set('');
    this.focus.set('editor');
  }

  protected cancel(): void {
    this.editor.set(null);
    this.error.set('');
    this.focus.set('heading');
  }

  protected lineEstimate(item: PurchaseItem): string | undefined {
    return purchaseItemEstimate(item)?.toString();
  }

  protected estimate(purchase: PlannedPurchase): string | undefined {
    return purchaseEstimate(purchase)?.toString();
  }

  protected difference(purchase: PlannedPurchase, amount: string): string | undefined {
    const estimated = purchaseEstimate(purchase);

    return estimated === undefined ? undefined : (BigInt(amount) - estimated).toString();
  }

  protected amount(minor?: string): string {
    return minor === undefined ? '' : formatMoney(minor, this.currency());
  }

  protected repeatDate(purchase: PlannedPurchase): string {
    return nextBudgetPeriod(budgetPeriodContaining('biweekly', purchase.date)).start;
  }

  protected toggle(purchase: PlannedPurchase, item: PurchaseItem, button: HTMLButtonElement): void {
    if (this.editor() || this.saving()) {
      return;
    }

    const section = item.done ? this.inCart() : this.toBuy();
    const index = section.findIndex(({ id }) => id === item.id);

    if (index === -1) {
      return;
    }

    this.focus.set({
      replacementId: (section[index + 1] ?? section[index - 1])?.id,
      top: button.getBoundingClientRect().top,
      scroll: button.closest('[data-slot="page-scroll"]') ?? button.ownerDocument.scrollingElement,
    });

    this.checklist.tick({ kind: 'tick-purchase-item', id: purchase.id, itemId: item.id, done: !item.done });
  }

  protected singleUnit(item: PurchaseItem): boolean {
    return !item.unit && /^1(?:\.0{1,3})?$/.test(item.quantity);
  }

  protected async removeItem(purchase: PlannedPurchase, item: PurchaseItem): Promise<void> {
    const saved = await this.save(() => ({ kind: 'remove-purchase-item', id: purchase.id, itemId: item.id }), {
      id: item.id,
      kind: 'item',
      purchase,
      item,
    });

    if (saved) {
      this.cancel();
    }
  }

  protected async archive(purchase: PlannedPurchase): Promise<void> {
    const saved = await this.save(() => ({ kind: 'archive-purchase', id: purchase.id, archived: !purchase.archived }));

    if (saved) {
      this.cancel();
    }
  }

  protected async submit(event: Event, form: HTMLFormElement, editor: Editor): Promise<void> {
    event.preventDefault();
    const values = new FormData(form);

    const saved = await this.save(() => this.operation(editor, values), editor);

    if (!saved) {
      return;
    }

    this.cancel();

    if (editor.kind === 'delete') {
      await this.router.navigate(['/household/purchases'], { queryParamsHandling: 'preserve' });

      return;
    }

    this.notice.set($localize`:@@householdPurchaseSaved:Purchase saved.`);

    if (editor.kind !== 'purchase' && editor.kind !== 'repeat') {
      return;
    }

    const purchaseId = editor.kind === 'repeat' ? editor.id : (editor.purchase?.id ?? editor.id);

    this.day.set(field(values, 'date'));

    await this.router.navigate(['/household/purchases/detail'], {
      fragment: purchaseId,
      queryParamsHandling: 'preserve',
    });
  }

  private operation({ kind, id, purchase, item }: Editor, fields: FormData): HouseholdPurchaseChange {
    const date = field(fields, 'date');

    if (kind === 'purchase') {
      const name = field(fields, 'name');
      const group = field(fields, 'group');
      const manualEstimateMinor = this.readAmount(fields, 'estimate');

      return purchase
        ? {
            kind: 'edit-purchase',
            id: purchase.id,
            changes: { name, date, group: group || null, manualEstimateMinor: manualEstimateMinor ?? null },
          }
        : {
            kind: 'create-purchase',
            value: { id, name, date, group: group || undefined, manualEstimateMinor, items: [] },
          };
    }

    if (!purchase) {
      throw new Error('household_purchase_unavailable');
    }

    switch (kind) {
      case 'item':
        return {
          kind: item ? 'edit-purchase-item' : 'add-purchase-item',
          id: purchase.id,
          item: {
            id,
            name: field(fields, 'name'),
            quantity: field(fields, 'quantity').replace(',', '.') || '1',
            unit: optionalField(fields, 'unit'),
            unitPriceMinor: this.readAmount(fields, 'price'),
          },
        };
      case 'record': {
        const accountId = optionalField(fields, 'accountId');

        return {
          kind: 'record-purchase',
          id: purchase.id,
          expenseId: id,
          date,
          payerId: field(fields, 'payer'),
          amountMinor: this.readAmount(fields, 'amount') ?? '',
          ...(accountId ? { accountId } : { account: optionalField(fields, 'account') }),
        };
      }
      case 'repeat':
        return { kind: 'repeat-purchase', id: purchase.id, newId: id, date };
      case 'delete':
        return { kind: 'delete-purchase', id: purchase.id };
    }
  }

  private readAmount(fields: FormData, name: string): string | undefined {
    const value = field(fields, name).replace(',', '.');

    return value ? parseMoney(value, this.currency()) : undefined;
  }

  private async save(build: () => HouseholdPurchaseChange, editor?: Editor): Promise<boolean> {
    const feedback = this.saveFeedback();
    const ready = await this.checklist.flushBeforeChange();

    if (!ready || !this.canSave()) {
      return feedback.reportFailure(() => this.error.set(this.saveError(undefined)));
    }

    this.saving.set(true);
    this.error.set('');
    this.notice.set('');

    try {
      const operation = build();

      const apply = (ledger: HouseholdLedger | null) => {
        if (!ledger || !this.editorMatches(ledger, editor)) {
          throw new Error('household_ledger_changed');
        }

        return changeHouseholdLedger(ledger, operation);
      };

      await this.store.save(apply, undefined, feedback.beforeWrite);

      return true;
    } catch (error) {
      return feedback.reportFailure(() => this.error.set(this.saveError(error)));
    } finally {
      this.saving.set(false);
    }
  }

  private editorMatches(ledger: HouseholdLedger, editor?: Editor): boolean {
    if (!editor?.purchase) {
      return true;
    }

    const current = ledger.plannedPurchases?.find(({ id }) => id === editor.purchase?.id);

    if (editor.item) {
      const item = current?.items.find(({ id }) => id === editor.item?.id);

      return JSON.stringify({ ...editor.item, done: false }) === JSON.stringify(item && { ...item, done: false });
    }

    return JSON.stringify(purchaseDetails(editor.purchase)) === JSON.stringify(purchaseDetails(current));
  }

  private saveError(error: unknown): string {
    const validation = householdEntryValidationError(error);

    if (validation) {
      return validation;
    }

    if (error instanceof HouseholdCapacityError) {
      return error.capacity.map((entry) => householdCapacityFull(entry, this.locale)).join(' ');
    }

    if (error instanceof HouseholdStorageLimit) {
      return householdStorageLimitMessage();
    }

    if (error instanceof HouseholdSaveDeferred) {
      return $localize`:@@householdPurchasePending:Check the sync status before trying again.`;
    }

    if (isSyncConflict(error) || (error instanceof Error && error.message === 'household_ledger_changed')) {
      return $localize`:@@householdPurchaseConflict:Your Household changed. Check the purchase and try again.`;
    }

    switch (error instanceof Error ? error.message : '') {
      case 'household_purchase_repeat_period':
        return $localize`:@@householdRepeatPeriod:Choose a date in another half-month.`;
      case 'household_purchase_limit':
        return $localize`:@@householdPurchaseLimit:You can keep up to ${maxHouseholdPurchases}:LIMIT: purchases. Delete an old purchase to make room.`;
      case 'household_purchase_items_limit':
        return $localize`:@@householdPurchaseItemsLimit:You can keep up to ${maxHouseholdPlanItems}:LIMIT: items. Delete an old purchase to make room.`;
      default:
        return $localize`:@@householdSaveError:Couldn’t save the change. Check the details and try again.`;
    }
  }

  private nearestVisibleControl({ scroll, top }: ChecklistPosition): HTMLElement | undefined {
    if (!scroll) {
      return;
    }

    const viewport =
      scroll === scroll.ownerDocument.scrollingElement
        ? { top: 0, bottom: scroll.clientHeight }
        : scroll.getBoundingClientRect();
    const controls = [this.addItemButton(), this.recordButton(), this.heading(), ...this.tickButtons()];
    let closest: HTMLElement | undefined;
    let distance = Infinity;

    for (const reference of controls) {
      const control = reference?.nativeElement;

      if (!control || control.matches(':disabled, [aria-disabled="true"]')) {
        continue;
      }

      const rect = control.getBoundingClientRect();
      const offset = Math.abs(rect.top - top);

      if (rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom && offset < distance) {
        closest = control;
        distance = offset;
      }
    }

    return closest;
  }

  private readonly focusPurchase = afterRenderEffect({
    earlyRead: () => {
      const position = this.focus();

      if (!position) {
        return;
      }

      if (position === 'heading' || position === 'editor') {
        const heading = position === 'heading' ? this.heading() : this.editorHeading();

        return { target: heading?.nativeElement };
      }

      const replacement = this.tickButtons().find(
        ({ nativeElement }) => nativeElement.id === position.replacementId,
      )?.nativeElement;
      const target = replacement ?? this.nearestVisibleControl(position);
      const delta = replacement ? replacement.getBoundingClientRect().top - position.top : 0;

      return { target, delta, scroll: position.scroll, options: { preventScroll: true } };
    },
    write: (measurement) => {
      const restore = measurement();

      if (!restore) {
        return;
      }

      if (restore.delta) {
        restore.scroll?.scrollBy({ top: restore.delta, behavior: 'instant' });
      }

      restore.target?.focus(restore.options);
      this.focus.set(null);
    },
  });
}
