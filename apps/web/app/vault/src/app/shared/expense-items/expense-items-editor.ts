import { ChangeDetectionStrategy, Component, input, linkedSignal, signal } from '@angular/core';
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

import { ItemIdentityFields } from '../item-identity-fields/item-identity-fields';

type ItemDraft = { name: string; quantity: string; unitPrice: string; amount: string; category: string };

const blankItem: ItemDraft = { name: '', quantity: '1', unitPrice: '', amount: '', category: '' };

@Component({
  selector: 'app-expense-items-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Field, Input, ItemIdentityFields, Text],
  host: { class: 'block min-w-0' },
  templateUrl: './expense-items-editor.html',
})
export class ExpenseItemsEditor {
  readonly items = input<readonly CategorizedExpenseItem[]>();
  private readonly edited = linkedSignal({ source: this.items, computation: () => false });

  readonly currency = input.required<Currency>();
  protected readonly rows = linkedSignal(() =>
    (this.items() ?? []).map((item, id) => ({
      id,
      name: item.name,
      quantity: item.quantity,
      amount: formatMoney(item.amountMinor, this.currency()),
      unitPrice: item.unitPriceMinor === undefined ? '' : formatMoney(item.unitPriceMinor, this.currency()),
      category: item.category ?? '',
    })),
  );
  protected readonly error = signal('');

  protected readonly nameLimit = maxExpenseItemNameLength;
  protected readonly itemLimit = maxExpenseItems;

  readonly prefix = input.required<string>();
  readonly categories = input(false);
  readonly warn = input(false);

  read(amountMinor: string): CategorizedExpenseItem[] | undefined | null {
    this.error.set('');

    if (!this.edited()) {
      return this.checkTotal(amountMinor, this.items()?.slice());
    }

    const money = (value: string) => parseMoney(value.trim().replace(',', '.'), this.currency());

    try {
      const items = categorizedExpenseItems.parse(
        this.rows().map(({ name, quantity, unitPrice, amount, category }) => ({
          name,
          quantity: quantity.trim().replace(',', '.'),
          amountMinor: money(amount),
          ...(unitPrice.trim() && { unitPriceMinor: money(unitPrice) }),
          ...(this.categories() && category.trim() && { category }),
        })),
      );

      return this.checkTotal(amountMinor, items);
    } catch {
      this.error.set($localize`:@@expenseItemsInvalid:Check each item’s name, quantity and amount.`);

      return null;
    }
  }

  reset(): void {
    this.rows.set([]);
    this.edited.set(false);
    this.error.set('');
  }

  protected add(): void {
    this.edited.set(true);
    this.rows.update((rows) => [...rows, { ...blankItem, id: (rows.at(-1)?.id ?? -1) + 1 }]);
  }

  protected remove(id: number): void {
    this.edited.set(true);
    this.rows.update((rows) => rows.filter((row) => row.id !== id));
    this.error.set('');
  }

  protected update(id: number, field: keyof ItemDraft, value: string): void {
    this.edited.set(true);
    this.rows.update((rows) => rows.map((row) => (row.id === id ? { ...row, [field]: value } : row)));
    this.error.set('');
  }

  private checkTotal(amountMinor: string, items: CategorizedExpenseItem[] | undefined) {
    if (!expenseItemsFit({ amountMinor, items })) {
      this.error.set($localize`:@@householdExpenseItemsTotal:Enter an amount that covers the items.`);

      return null;
    }

    return items;
  }
}
