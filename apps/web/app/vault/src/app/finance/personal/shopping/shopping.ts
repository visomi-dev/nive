import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  signal,
  viewChild,
  viewChildren,
  type ElementRef,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  financeOperations,
  formatMoney,
  groupShoppingItems,
  parseMoney,
  positiveMinor,
  shoppingListsView,
  shoppingItemEstimate,
  shoppingSuggestions,
  type FinanceOperation,
  type ShoppingItem,
  type ShoppingListView,
} from '@nive/finance';
import { Button, Checkbox, Field, Heading, Input, Link, LinkButton, Select, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { MoreOptions } from '@nive/web-angular/shared/more-options/more-options';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';

import { injectFinanceSaveFeedback } from '../../finance-save-notice';
import { VaultWorkspace } from '../../../db/vault-workspace';
import { LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerDay } from '../ledger-day';
import { LedgerStore } from '../ledger-store';
import { LedgerDate, LedgerMoney, localDate } from '../ledger-view';
import {
  ShoppingCategoryField,
  shoppingCategoryChange,
  shoppingCategoryLabels,
} from '../../../shared/shopping-category-field/shopping-category-field';
import { WorkspaceBackLink } from '../../../shared/workspace-back-link';
import { topicRoute } from '../personal-route';

type Editor =
  | { listId: string; kind: 'rename' }
  | { listId: string; kind: 'item'; item?: ShoppingItem }
  | { listId: string; kind: 'purchase'; date: string };
type Focus = { kind: 'editor' } | { kind: 'list'; id: string };

@Component({
  selector: 'app-personal-shopping',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    WelcomeArt,
    ActionRow,
    MoreOptions,
    WorkspaceBackLink,
    Button,
    LinkButton,
    NavigationHeading,
    Checkbox,
    ShoppingCategoryField,
    Field,
    Heading,
    Input,
    Link,
    Select,
    Text,
    RouterLink,
    LedgerDate,
    LedgerMoney,
    NgTemplateOutlet,
  ],
  templateUrl: './shopping.html',
})
export class Shopping {
  private readonly store = inject(LedgerStore);
  private readonly changes = inject(LedgerChanges);
  private readonly workspace = inject(VaultWorkspace);
  private readonly locale = inject(LOCALE_ID);
  private readonly router = inject(Router);
  private readonly today = inject(LedgerDay).today;

  private readonly focusTarget = signal<Focus | null>(null);

  private readonly suggestions = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? shoppingSuggestions(ledger) : [];
  });

  private readonly saveFeedback = injectFinanceSaveFeedback('personal', () => Boolean(this.store.ledger()));
  private readonly editorField = viewChild<ElementRef<HTMLInputElement>>('editorField');
  private readonly listHeadings = viewChildren<ElementRef<HTMLHeadingElement>>('listHeading');
  private readonly heading = viewChild.required<ElementRef<HTMLHeadingElement>>('heading');

  protected readonly saving = signal(false);
  protected readonly editor = signal<Editor | null>(null);
  protected readonly itemEstimate = signal({ value: '', suggested: false });
  protected readonly status = signal('');
  protected readonly error = signal('');
  protected readonly amountError = signal('');
  protected readonly savingEditor = signal(false);

  protected readonly lists = computed(() => {
    const ledger = this.store.ledger();

    return ledger
      ? shoppingListsView(ledger, this.today()).map((list) => ({
          ...list,
          itemGroups: groupShoppingItems(list.pendingItems, shoppingItemEstimate),
          purchases: list.purchases.map((purchase) => ({
            ...purchase,
            itemGroups: groupShoppingItems(purchase.items, shoppingItemEstimate),
          })),
          unpricedCount: list.pendingItems.filter(({ estimateMinor }) => estimateMinor === undefined).length,
        }))
      : [];
  });

  protected readonly route = topicRoute();
  protected readonly id = this.route.id;
  protected readonly detail = computed(() => this.lists().find(({ id }) => id === this.id()));
  protected readonly detailsInView = computed(() => {
    if (!this.route.routed) {
      return this.lists();
    }

    const selected = this.detail();

    return selected ? [selected] : [];
  });
  protected readonly multipleCurrencies = computed(
    () => new Set(this.store.ledger()?.accounts.map(({ currency }) => currency)).size > 1,
  );
  protected readonly toBuy = computed(() =>
    this.lists().reduce((total, list) => total + (list.archived ? 0 : list.pendingItems.length), 0),
  );
  protected readonly canWrite = computed(
    () => this.workspace.canWriteObject() && !this.changes.busy() && !this.saving(),
  );
  protected readonly accounts = computed(() => this.store.ledger()?.accounts.filter(({ archived }) => !archived) ?? []);
  protected readonly categories = computed(() => {
    const ledger = this.store.ledger();
    const categories = new Set<string>();

    for (const entry of [...(ledger?.budgets ?? []), ...(ledger?.movements ?? []), ...(ledger?.shoppingLists ?? [])]) {
      if (entry.category) {
        categories.add(entry.category);
      }
    }

    return [...categories].sort((a, b) => a.localeCompare(b, this.locale));
  });

  protected readonly itemCategoryLabels = shoppingCategoryLabels;
  protected readonly selected = signal<ReadonlySet<string>>(new Set());

  protected suggestionsFor(currency: ShoppingListView['currency']) {
    return this.suggestions().filter((suggestion) => suggestion.currency === currency);
  }

  protected estimateForInput(estimate: string | undefined, currency: ShoppingListView['currency']): string {
    return estimate ? formatMoney(estimate, currency) : '';
  }

  protected suggestEstimate(name: string, currency: ShoppingListView['currency']): void {
    const { value, suggested } = this.itemEstimate();

    if (value && !suggested) {
      return;
    }

    const suggestion = this.suggestionsFor(currency).find(
      (item) => item.name.toLowerCase() === name.trim().toLowerCase(),
    );

    this.itemEstimate.set({ value: this.estimateForInput(suggestion?.estimateMinor, currency), suggested: true });
  }

  protected setItemEstimate(value: string): void {
    this.amountError.set('');
    this.itemEstimate.set({ value, suggested: false });
  }

  protected openEditor(editor: Editor): void {
    this.clearMessages();
    this.itemEstimate.set({ value: '', suggested: false });
    this.editor.set(editor);
    this.focusTarget.set({ kind: 'editor' });
  }

  protected editItem(list: ShoppingListView, item: ShoppingItem): void {
    this.openEditor({ listId: list.id, kind: 'item', item });
    this.itemEstimate.set({ value: this.estimateForInput(item.estimateMinor, list.currency), suggested: false });
  }

  protected startPurchase(list: ShoppingListView): void {
    this.selected.set(new Set(list.pendingItems.map(({ id }) => id)));
    this.openEditor({ listId: list.id, kind: 'purchase', date: localDate() });
  }

  protected toggleItem(id: string, checked: boolean): void {
    this.selected.update((items) => {
      const next = new Set(items);

      if (checked) {
        next.add(id);
      } else {
        next.delete(id);
      }

      return next;
    });
  }

  protected cancel(listId: string): void {
    this.clearMessages();
    this.editor.set(null);
    this.focusTarget.set({ kind: 'list', id: listId });
  }

  protected async create(event: SubmitEvent, name: string, accountId: string, category: string): Promise<void> {
    event.preventDefault();
    this.clearMessages();

    const operation = financeOperations.create_shopping_list.safeParse({
      kind: 'create_shopping_list',
      list: { name, accountId, category },
    });

    if (!operation.success) {
      this.error.set($localize`:@@shoppingListInvalid:Enter a list name, an account and a category.`);

      return;
    }

    const saved = await this.save(operation.data, $localize`:@@shoppingListCreated:Shopping list created.`);

    if (!saved || !('listId' in saved)) {
      return;
    }

    (event.target as HTMLFormElement).reset();
    this.editor.set(null);

    if (this.route.routed) {
      await this.router.navigate(['/personal/shopping/detail'], {
        fragment: saved.listId,
        queryParamsHandling: 'preserve',
      });
    } else {
      this.focusTarget.set({ kind: 'list', id: saved.listId });
    }
  }

  protected async update(
    listId: string,
    change: Extract<FinanceOperation, { kind: 'update_shopping_list' }>['change'],
  ) {
    this.clearMessages();

    const operation = financeOperations.update_shopping_list.safeParse({
      kind: 'update_shopping_list',
      listId,
      change,
    });

    if (!operation.success) {
      this.error.set($localize`:@@shoppingNameInvalid:Enter a name of up to 80 characters.`);

      return;
    }

    if (!this.canWrite()) {
      return;
    }

    this.savingEditor.set(change.action === 'rename' || change.action === 'edit_item' || change.action === 'add_item');

    const saved = await this.save(operation.data, $localize`:@@shoppingListSaved:Shopping list updated.`).finally(() =>
      this.savingEditor.set(false),
    );

    if (!saved) {
      return;
    }

    this.editor.set(null);
    this.focusTarget.set({ kind: 'list', id: listId });
  }

  protected async saveItem(event: SubmitEvent, list: ShoppingListView, name: string, estimate: HTMLInputElement) {
    event.preventDefault();
    this.clearMessages();

    const editor = this.editor();

    if (editor?.kind !== 'item') {
      return;
    }

    const estimateMinor = estimate.value.trim() ? this.readAmount(estimate, list.currency) : undefined;

    if (estimateMinor === null) {
      return;
    }

    const item = {
      name,
      estimateMinor,
      category: shoppingCategoryChange(new FormData(estimate.form!), editor.item?.category),
    };

    await this.update(
      list.id,
      editor.item ? { action: 'edit_item', itemId: editor.item.id, item } : { action: 'add_item', item },
    );
  }

  protected async purchase(
    event: SubmitEvent,
    list: ShoppingListView,
    amount: HTMLInputElement,
    date: string,
    note: string,
  ) {
    event.preventDefault();
    this.clearMessages();

    const amountMinor = this.readAmount(amount, list.currency);

    if (!amountMinor) {
      return;
    }

    const items = list.pendingItems.filter(({ id }) => this.selected().has(id));
    const operation = financeOperations.record_purchase.safeParse({
      kind: 'record_purchase',
      listId: list.id,
      itemIds: items.map(({ id }) => id),
      amountMinor,
      date,
      note,
    });

    if (!operation.success) {
      this.error.set(
        $localize`:@@shoppingPurchaseInvalid:Select the items you bought and enter a valid purchase date.`,
      );

      return;
    }

    const saved = await this.save(operation.data, $localize`:@@shoppingPurchaseSaved:Purchase recorded.`);

    if (!saved) {
      return;
    }

    this.editor.set(null);
    this.focusTarget.set({ kind: 'list', id: list.id });
  }

  private readAmount(input: HTMLInputElement, currency: ShoppingListView['currency']): string | null {
    try {
      return positiveMinor.parse(parseMoney(input.value.trim(), currency));
    } catch {
      this.amountError.set($localize`:@@shoppingAmountInvalid:Enter a positive amount for this currency.`);
      input.focus();

      return null;
    }
  }

  private async save(operation: FinanceOperation, message: string) {
    if (!this.canWrite()) {
      return null;
    }

    this.saving.set(true);
    const feedback = this.saveFeedback();

    try {
      const saved = await this.changes.save(operation, undefined, feedback.beforeWrite);

      if (saved) {
        this.status.set(message);
      }

      return saved;
    } catch (error) {
      feedback.reportFailure(() => this.error.set(ledgerChangeError(error)));

      return null;
    } finally {
      this.saving.set(false);
    }
  }

  private clearMessages(): void {
    this.error.set('');
    this.amountError.set('');
    this.status.set('');
  }

  private readonly focusControl = afterRenderEffect({
    write: () => {
      const target = this.focusTarget();

      if (!target) {
        return;
      }

      let control = this.heading();

      if (target.kind === 'editor') {
        control = this.editorField() ?? control;
      } else if (target.kind === 'list') {
        control =
          this.listHeadings().find(({ nativeElement }) => nativeElement.id === `shopping-${target.id}`) ?? control;
      }

      this.focusTarget.set(null);
      control.nativeElement.focus();
    },
  });
}
