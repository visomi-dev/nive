import { DecimalPipe, NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import {
  comparePersonalShoppingExpense,
  compareShoppingExpense,
  groupShoppingItems,
  normalizedItemName,
  notItemizedMinor,
  type CategorizedExpenseItem,
  type Currency,
  type Ledger,
  type ShoppingCadence,
  type ShoppingCategory,
  type ShoppingChange,
  type ShoppingExpense,
  type ShoppingItemOverride,
  type ShoppingOverrides,
} from '@nive/finance';
import type { HouseholdExpense, HouseholdLedger } from '@nive/household';
import { Button, Checkbox, Dialog, Disclosure, Heading, Radio, Text } from '@nive/web-angular/ui';

import {
  formatLedgerMoney,
  LedgerDate,
  LedgerMoney,
  type LedgerCurrencyDisplay,
} from '../../finance/personal/ledger-view';

type CategoryRow = {
  name: string;
  category?: string;
  item?: CategorizedExpenseItem;
  change?: ShoppingChange;
  settingKey?: string;
};

@Component({
  selector: 'app-expense-items-detail',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Button,
    Checkbox,
    DecimalPipe,
    Dialog,
    Disclosure,
    Heading,
    LedgerDate,
    LedgerMoney,
    NgTemplateOutlet,
    Radio,
    Text,
  ],
  host: { class: 'block min-w-0' },
  templateUrl: './expense-items-detail.html',
  styleUrl: './expense-items-detail.css',
})
export class ExpenseItemsDetail {
  private readonly locale = inject(LOCALE_ID);

  private readonly adjustmentDialog = viewChild(Dialog);

  private readonly original = computed(() => this.compare());

  protected readonly expanded = signal(false);
  protected readonly overrides = signal<ShoppingOverrides>(new Map());
  protected readonly editing = signal<CategoryRow | undefined>(undefined);
  protected readonly cadence = signal<ShoppingCadence | undefined>(undefined);
  protected readonly oneOff = signal(false);

  readonly purchase = input<
    | { space: 'personal'; ledger: Ledger; entry: Ledger['movements'][number] }
    | { space: 'household'; ledger: HouseholdLedger; entry: HouseholdExpense }
  >();
  protected readonly date = computed(() => {
    const purchase = this.purchase();

    return purchase?.space === 'personal' ? purchase.entry.movement.date : purchase?.entry.date;
  });
  protected readonly comparisonResult = computed(() => {
    const overrides = this.overrides();

    return overrides.size ? this.compare(overrides) : this.original();
  });
  protected readonly showComparison = computed(() => {
    const startingStatus = this.original()?.status;

    return startingStatus === 'compared' || startingStatus === 'nothing-due';
  });
  protected readonly result = computed(() => {
    const comparison = this.comparisonResult();

    return comparison?.status === 'compared' ? comparison : undefined;
  });

  readonly items = input.required<readonly CategorizedExpenseItem[]>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly amountMinor = input.required<string>({ alias: 'amount-minor' });
  protected readonly remaining = computed(() => {
    const remainder = notItemizedMinor({ items: this.items(), amountMinor: this.amountMinor() });

    return remainder > 0n ? remainder.toString() : undefined;
  });
  protected readonly groups = computed(() => {
    const starting = this.original();
    const changes = new Map(this.result()?.changes.map((change) => [change.key, change]));
    const absent = new Map(
      starting?.status === 'compared'
        ? starting.changes.filter(({ reason }) => reason === 'missing').map((change) => [change.key, change])
        : [],
    );
    const seen = new Set<string>();
    const rows = this.items().map((item): CategoryRow => {
      const key = normalizedItemName(item.name);
      const change = changes.get(key);
      const settingKey = !key || seen.has(key) ? undefined : key;

      changes.delete(key);
      absent.delete(key);
      seen.add(key);

      return { name: item.name, category: item.category, item, change, settingKey };
    });

    for (const change of changes.values()) {
      absent.set(change.key, change);
    }

    // A missing item stays reachable if its adjustment removes it from the comparison.
    for (const { key, name, category } of absent.values()) {
      rows.push({ name, category, change: changes.get(key), settingKey: key || undefined });
    }

    return groupShoppingItems(rows, ({ item }) => item && BigInt(item.amountMinor));
  });

  protected readonly cadences = [
    { value: undefined, label: $localize`:@@shoppingSettingHistory:Use my past purchases` },
    { value: 'fortnightly', label: $localize`:@@shoppingSettingFortnightly:Every 2 weeks` },
    { value: 'monthly', label: $localize`:@@shoppingSettingMonthly:Every month` },
    { value: 'occasional', label: $localize`:@@shoppingSettingOccasional:Now and then` },
  ] as const;
  protected readonly categoryName: Record<ShoppingCategory, string> = {
    produce: $localize`:@@shoppingCompareProduce:Fruit and vegetables`,
    'meat-fish': $localize`:@@shoppingCompareMeat:Meat and fish`,
    'dairy-eggs': $localize`:@@shoppingCompareDairy:Dairy and eggs`,
    bakery: $localize`:@@shoppingCompareBakery:Bread and pastries`,
    pantry: $localize`:@@shoppingComparePantry:Pantry`,
    frozen: $localize`:@@shoppingCompareFrozen:Frozen foods`,
    drinks: $localize`:@@shoppingCompareDrinks:Drinks`,
    cleaning: $localize`:@@shoppingCompareCleaning:Cleaning`,
    'personal-care': $localize`:@@shoppingCompareCare:Personal care`,
    'household-needs': $localize`:@@shoppingCompareHousehold:Home supplies`,
    uncategorized: $localize`:@@shoppingCompareUncategorized:Uncategorized`,
  };

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly headingId = input.required<string>({ alias: 'heading-id' });
  readonly currency = input.required<Currency>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly currencyDisplay = input<LedgerCurrencyDisplay>('own', { alias: 'currency-display' });

  protected adjustmentLabel(name: string): string {
    return $localize`:@@shoppingSettingActionLabel:Adjust ${name}:ITEM:`;
  }

  protected adjust(row: CategoryRow, key: string, trigger: HTMLButtonElement): void {
    const rule = this.overrides().get(key);

    this.editing.set(row);
    this.cadence.set(rule?.cadence);
    this.oneOff.set(Boolean(rule?.oneOffExpenseIds?.size));
    // Safari does not focus a button on pointer activation.
    trigger.focus({ preventScroll: true });
  }

  protected applyAdjustment(): void {
    const key = this.editing()?.settingKey;
    const id = this.purchase()?.entry.id;

    if (key === undefined || !id) {
      return;
    }

    const cadence = this.cadence();
    const rule: ShoppingItemOverride = {
      ...(cadence && { cadence }),
      ...(this.oneOff() && { oneOffExpenseIds: new Set([id]) }),
    };
    const overrides = new Map(this.overrides());

    if (rule.cadence || rule.oneOffExpenseIds) {
      overrides.set(key, rule);
    } else {
      overrides.delete(key);
    }

    this.overrides.set(overrides);
  }

  protected signedMoney(amount: string): string {
    const value = formatLedgerMoney(amount, this.currency(), this.locale, this.currencyDisplay(), true);

    return BigInt(amount) > 0n ? `+${value}` : value;
  }

  protected absoluteMoney(amount: string): string {
    return formatLedgerMoney(amount.replace(/^-/, ''), this.currency(), this.locale, this.currencyDisplay(), true);
  }

  private compare(overrides?: ShoppingOverrides) {
    const purchase = this.purchase();

    if (!purchase || purchase.entry.voided || !this.items().length) {
      return undefined;
    }

    if (purchase.space === 'personal') {
      return comparePersonalShoppingExpense(purchase.ledger, purchase.entry, this.currency(), overrides);
    }

    const { currency, expenses } = purchase.ledger;

    function* history(): Iterable<ShoppingExpense> {
      for (const expense of expenses) {
        yield { ...expense, currency };
      }
    }

    return compareShoppingExpense({ ...purchase.entry, currency }, history(), overrides);
  }

  private readonly openAdjustment = afterRenderEffect(() => {
    this.adjustmentDialog()?.showModal();
  });
}
