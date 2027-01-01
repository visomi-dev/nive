import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { shoppingCategories, type ShoppingCategory } from '@nive/finance';
import { Field, Select } from '@nive/web-angular/ui';

export const shoppingCategoryLabels = {
  produce: $localize`:@@shoppingCategoryProduce:Fruit and vegetables`,
  'meat-fish': $localize`:@@shoppingCategoryMeatFish:Meat and fish`,
  'dairy-eggs': $localize`:@@shoppingCategoryDairyEggs:Dairy and eggs`,
  bakery: $localize`:@@shoppingCategoryBakery:Bakery`,
  pantry: $localize`:@@shoppingCategoryPantry:Pantry`,
  frozen: $localize`:@@shoppingCategoryFrozen:Frozen`,
  drinks: $localize`:@@shoppingCategoryDrinks:Drinks`,
  cleaning: $localize`:@@shoppingCategoryCleaning:Cleaning`,
  'personal-care': $localize`:@@shoppingCategoryPersonalCare:Personal care`,
  'household-needs': $localize`:@@shoppingCategoryHouseholdNeeds:Household needs`,
  uncategorized: $localize`:@@shoppingCategoryUncategorized:Uncategorized`,
} satisfies Record<ShoppingCategory, string>;

export function shoppingCategoryChange(fields: FormData, saved?: string): string | undefined {
  const selected = fields.get('category');

  return typeof selected === 'string' && selected !== (saved ?? 'automatic') ? selected : undefined;
}

@Component({
  selector: 'app-shopping-category-field',
  imports: [Field, Select],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-field label="Category" i18n-label="@@shoppingItemCategory" [control-id]="controlId()">
      <select appUI [id]="controlId()" name="category">
        <option value="automatic" [selected]="category() === undefined" i18n="@@shoppingCategoryAutomatic">
          Automatic
        </option>

        @for (option of options(); track option.value) {
          <option [value]="option.value" [selected]="category() === option.value">{{ option.label }}</option>
        }
      </select>
    </app-field>
  `,
})
export class ShoppingCategoryField {
  readonly prefix = input.required<string>();

  protected readonly controlId = computed(() => `${this.prefix()}-category`);

  readonly category = input<string>();

  protected readonly options = computed(() => {
    const stored = this.category();
    const unknown = stored !== undefined && shoppingCategories.every((key) => key !== stored);

    return shoppingCategories.map((key) => ({
      value: key === 'uncategorized' && unknown ? stored : key,
      label: shoppingCategoryLabels[key],
    }));
  });
}
