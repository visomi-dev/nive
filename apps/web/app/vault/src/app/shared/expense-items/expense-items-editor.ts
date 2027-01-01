import {
  ChangeDetectionStrategy,
  Component,
  afterRenderEffect,
  input,
  linkedSignal,
  signal,
  viewChild,
  viewChildren,
  type ElementRef,
} from '@angular/core';
import {
  categorizedExpenseItems,
  expenseItemsFit,
  formatMoney,
  maxExpenseItemNameLength,
  maxExpenseItems,
  parseMoney,
  type CategorizedExpenseItem,
  type Currency,
} from '@nive/finance';
import { Button, Field, Input, Text } from '@nive/web-angular/ui';

import { LedgerMoney, type LedgerCurrencyDisplay } from '../../finance/personal/ledger-view';
import { ItemIdentityFields } from '../item-identity-fields/item-identity-fields';

type ItemDraft = { name: string; quantity: string; unitPrice: string; amount: string; category: string };
type ItemRow = ItemDraft & { id: number; saved: boolean; open: boolean };
type EditorFocus = 'add' | 'breakdown' | { id: number; target: 'name' | 'summary' };

const blankItem: ItemDraft = { name: '', quantity: '1', unitPrice: '', amount: '', category: '' };

@Component({
  selector: 'app-expense-items-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Field, Input, ItemIdentityFields, LedgerMoney, Text],
  host: { class: 'block min-w-0' },
  templateUrl: './expense-items-editor.html',
})
export class ExpenseItemsEditor {
  private readonly identities = viewChildren(ItemIdentityFields);

  readonly items = input<readonly CategorizedExpenseItem[]>();

  private readonly edited = linkedSignal({ source: this.items, computation: () => false });
  private readonly focus = signal<EditorFocus | null>(null);

  private readonly breakdown = viewChild.required<ElementRef<HTMLElement>>('breakdown');
  private readonly addButton = viewChild<ElementRef<HTMLButtonElement>>('addButton');
  private readonly summaries = viewChildren<ElementRef<HTMLElement>>('itemSummary');

  readonly currency = input.required<Currency>();
  protected readonly rows = linkedSignal<ItemRow[]>(() =>
    (this.items() ?? []).map((item, id) => ({
      id,
      saved: true,
      open: false,
      name: item.name,
      quantity: item.quantity,
      amount: formatMoney(item.amountMinor, this.currency()),
      unitPrice: item.unitPriceMinor === undefined ? '' : formatMoney(item.unitPriceMinor, this.currency()),
      category: item.category ?? '',
    })),
  );
  protected readonly open = linkedSignal(() => Boolean(this.items()?.length));
  protected readonly error = signal<{ message: string; rowId?: number } | null>(null);

  protected readonly nameLimit = maxExpenseItemNameLength;
  protected readonly itemLimit = maxExpenseItems;

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly currencyDisplay = input<LedgerCurrencyDisplay>('own', { alias: 'currency-display' });
  readonly prefix = input.required<string>();
  readonly categories = input(false);
  readonly warn = input(false);

  read(amountMinor: string): CategorizedExpenseItem[] | undefined | null {
    this.error.set(null);

    if (!this.edited()) {
      return this.checkTotal(amountMinor, this.items()?.slice());
    }

    const items: CategorizedExpenseItem[] = [];

    for (const { id, saved, name, quantity, unitPrice, amount, category } of this.rows()) {
      if (!saved && !name.trim() && !unitPrice.trim() && !amount.trim()) {
        continue;
      }

      try {
        const item = categorizedExpenseItems.element.parse({
          name,
          quantity: quantity.trim().replace(',', '.'),
          amountMinor: this.money(amount),
          ...(unitPrice.trim() && { unitPriceMinor: this.money(unitPrice) }),
          ...(this.categories() && category.trim() && { category }),
        });

        items.push(item);
      } catch {
        this.error.set({
          rowId: id,
          message: $localize`:@@expenseItemsInvalid:Check each item’s name, quantity and amount.`,
        });

        this.open.set(true);
        this.setRowOpen(id, true);
        this.focus.set({ id, target: 'summary' });

        return null;
      }
    }

    return this.checkTotal(amountMinor, items.length || this.items() !== undefined ? items : undefined);
  }

  reset(): void {
    this.rows.set([]);
    this.edited.set(false);
    this.error.set(null);
    this.focus.set(null);
  }

  protected add(): void {
    const rows = this.rows();

    if (rows.length >= this.itemLimit) {
      return;
    }

    const id = (rows.at(-1)?.id ?? -1) + 1;

    this.edited.set(true);
    this.rows.set([...rows, { ...blankItem, id, saved: false, open: true }]);
    this.focus.set({ id, target: 'name' });
  }

  protected remove(id: number): void {
    const rows = this.rows();
    const index = rows.findIndex((row) => row.id === id);
    const neighbour = rows[index + 1] ?? rows[index - 1];

    this.edited.set(true);
    this.rows.set(rows.filter((row) => row.id !== id));
    this.error.set(null);
    this.focus.set(neighbour ? { id: neighbour.id, target: 'summary' } : 'add');
  }

  protected update(id: number, field: keyof ItemDraft, value: string): void {
    this.edited.set(true);
    this.rows.update((rows) => rows.map((row) => (row.id === id ? { ...row, [field]: value } : row)));
    this.error.set(null);
  }

  protected setRowOpen(id: number, open: boolean): void {
    this.rows.update((rows) => rows.map((row) => (row.id === id && row.open !== open ? { ...row, open } : row)));
  }

  protected previewAmount(value: string): string | null {
    try {
      return value.trim() ? this.money(value) : null;
    } catch {
      return null;
    }
  }

  private money(value: string): string {
    return parseMoney(value.trim().replace(',', '.'), this.currency());
  }

  private checkTotal(amountMinor: string, items: CategorizedExpenseItem[] | undefined) {
    if (!expenseItemsFit({ amountMinor, items })) {
      this.error.set({ message: $localize`:@@householdExpenseItemsTotal:Enter an amount that covers the items.` });
      this.open.set(true);
      this.focus.set('breakdown');

      return null;
    }

    return items;
  }

  private readonly focusAfterRender = afterRenderEffect({
    write: () => {
      const focus = this.focus();

      if (!focus) {
        return;
      }

      if (focus === 'add') {
        this.addButton()?.nativeElement.focus();
      } else if (focus === 'breakdown') {
        this.breakdown().nativeElement.focus();
      } else if (focus.target === 'name') {
        this.identities()
          .find((fields) => fields.prefix() === `${this.prefix()}-item-${focus.id}`)
          ?.focusName();
      } else {
        const index = this.rows().findIndex((row) => row.id === focus.id);

        this.summaries()[index]?.nativeElement.focus();
      }

      this.focus.set(null);
    },
  });
}
