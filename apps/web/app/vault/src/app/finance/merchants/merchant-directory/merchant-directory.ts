import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  input,
  linkedSignal,
  signal,
  viewChild,
  untracked,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  localCalendarDate,
  merchantChangeNeedsApproval,
  merchantReports,
  shiftSpendingMonth,
  type Currency,
  type MerchantChange,
} from '@nive/finance';
import { actionRowIcons } from '@nive/web-angular/shared/action-row/action-row';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Link, LinkButton, Select } from '@nive/web-angular/ui';

import { PeriodControl } from '../../../shared/period-control/period-control';
import { WorkspaceBackLink } from '../../../shared/workspace-back-link';
import { injectFinanceSaveFeedback } from '../../finance-save-notice';
import { LedgerConfirmation } from '../../personal/ledger-confirmation';
import { LedgerDate, formatLedgerMoney, type LedgerCurrencyDisplay } from '../../personal/ledger-view';
import { MerchantEditor } from '../merchant-editor/merchant-editor';
import {
  merchantReviewGroups,
  quarterEnd,
  quarterStart,
  type MerchantDirectory as Directory,
  type MerchantSave,
} from '../merchant-view';

@Component({
  selector: 'app-merchant-directory',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Button,
    Heading,
    LedgerConfirmation,
    LedgerDate,
    Link,
    LinkButton,
    MerchantEditor,
    NavigationHeading,
    PeriodControl,
    RouterLink,
    Select,
    WorkspaceBackLink,
  ],
  templateUrl: './merchant-directory.html',
  styleUrl: './merchant-directory.css',
})
export class MerchantDirectory {
  private readonly locale = inject(LOCALE_ID);
  private readonly router = inject(Router);
  private readonly destroy = inject(DestroyRef);

  private readonly confirmation = viewChild.required(LedgerConfirmation);

  protected readonly currency = linkedSignal<readonly Currency[], Currency | undefined>({
    source: () => this.directory().currencies,
    computation: (currencies, previous) =>
      previous?.value && currencies.includes(previous.value) ? previous.value : currencies[0],
  });
  private readonly currentMonth = localCalendarDate().slice(0, 7);
  private readonly currentQuarter = quarterStart(this.currentMonth);

  protected readonly quarter = signal(this.currentQuarter);

  readonly directory = input.required<Directory>();
  private readonly inPeriod = computed(() => {
    const from = `${this.quarter()}-01`;
    const to = quarterEnd(this.quarter());

    return this.directory().expenses.filter(
      ({ currency, date }) => currency === this.currency() && date >= from && date <= to,
    );
  });
  private readonly totals = computed(
    () => new Map(merchantReports(this.inPeriod()).map((row) => [row.merchantId, row])),
  );
  private readonly rows = computed(() =>
    this.directory()
      .merchants.map((merchant) => ({ merchant, total: this.totals().get(merchant.id) }))
      .sort((left, right) => {
        const delta = BigInt(right.total?.amountMinor ?? 0) - BigInt(left.total?.amountMinor ?? 0);

        if (delta !== 0n) {
          return delta > 0n ? 1 : -1;
        }

        return left.merchant.name.localeCompare(right.merchant.name, this.locale);
      }),
  );

  private readonly personalFeedback = injectFinanceSaveFeedback('personal');
  private readonly householdFeedback = injectFinanceSaveFeedback('household');
  private readonly monthFormat = new Intl.DateTimeFormat(this.locale, { month: 'short', timeZone: 'UTC' });
  private readonly quantityFormat = new Intl.NumberFormat(this.locale, { maximumFractionDigits: 3 });

  protected readonly editorOpened = linkedSignal<{ key: string; allowed: boolean }, boolean>({
    source: () => ({ key: this.pageKey(), allowed: this.edit() && this.editable() }),
    computation: (state, previous) => state.allowed || Boolean(previous?.source.key === state.key && previous.value),
  });

  readonly fragment = input<string | null>(null);

  protected readonly selected = computed(() => this.directory().merchants.find(({ id }) => id === this.fragment()));

  readonly screen = input<string | null>(null);

  protected readonly pageKey = computed(() => `${this.screen() ?? ''}:${this.selected()?.id ?? ''}`);
  protected readonly editOriginal = linkedSignal({
    source: this.pageKey,
    computation: () => untracked(this.selected),
  });
  protected readonly busy = signal(false);
  protected readonly error = linkedSignal({ source: this.pageKey, computation: () => '' });
  protected readonly saved = linkedSignal({ source: this.pageKey, computation: () => '' });
  protected readonly reviewing = linkedSignal({ source: this.pageKey, computation: () => false });
  protected readonly destination = linkedSignal({ source: this.pageKey, computation: () => '' });

  protected readonly list = computed(() => !this.screen() || (this.screen() === 'add' && !this.editorOpened()));

  protected readonly listLabel = $localize`:@@merchantList:Merchants`;

  protected readonly title = computed(() => (this.list() ? this.listLabel : this.detailTitle()));

  readonly space = input.required<'personal' | 'household'>();

  protected readonly base = computed(() => `/${this.space()}/merchants`);
  protected readonly unlinked = computed(() => this.screen() === 'unlinked');
  protected readonly edit = computed(() => this.screen() === 'add' || this.screen() === 'edit');
  protected readonly quarters = computed(() =>
    [...new Set([this.currentQuarter, ...this.directory().expenses.map(({ date }) => quarterStart(date))])].sort(),
  );
  protected readonly periodLabel = computed(() => this.quarterLabel(this.quarter()));
  protected readonly periodChoices = computed(() =>
    [...this.quarters()].reverse().map((value) => ({ value, label: this.quarterLabel(value), total: '' })),
  );
  protected readonly previous = computed(() =>
    this.quarters()
      .filter((period) => period < this.quarter())
      .at(-1),
  );
  protected readonly next = computed(() => this.quarters().find((period) => period > this.quarter()));
  protected readonly active = computed(() => this.rows().filter(({ merchant, total }) => !merchant.archived || total));
  protected readonly archived = computed(() =>
    this.rows().filter(({ merchant, total }) => merchant.archived && !total),
  );
  protected readonly noMerchant = computed(() => this.totals().get(null));
  protected readonly detail = computed(() => this.totals().get(this.selected()?.id ?? null));
  protected readonly expenses = computed(() =>
    this.inPeriod()
      .filter(({ merchantId }) => merchantId === this.selected()?.id)
      .sort((a, b) => b.date.localeCompare(a.date)),
  );
  protected readonly destinations = computed(() =>
    this.directory().merchants.filter(({ id, archived }) => id !== this.selected()?.id && !archived),
  );
  protected readonly suggestions = computed(() =>
    this.reviewing() ? merchantReviewGroups(this.inPeriod(), this.directory().merchants) : [],
  );
  protected readonly monthly = computed(() => {
    const quarter = this.quarter();
    const totals = new Map(this.detail()?.months.map(({ month, amountMinor }) => [month, amountMinor]));
    const months = [quarter, shiftSpendingMonth(quarter, 1), shiftSpendingMonth(quarter, 2)]
      .filter((month) => quarter !== this.currentQuarter || month <= this.currentMonth)
      .map((month) => ({ month, amountMinor: totals.get(month) ?? '0' }));
    const max = months.reduce((largest, { amountMinor }) => {
      const amount = BigInt(amountMinor);

      return amount > largest ? amount : largest;
    }, 0n);

    return months.map(({ month, amountMinor }) => ({
      month,
      label: this.monthLabel(month),
      amountMinor,
      percent: max > 0n ? Number((BigInt(amountMinor) * 10000n) / max) / 100 : 0,
    }));
  });

  protected readonly expenseLabel = $localize`:@@personalMovementExpense:Expense`;
  protected readonly shopIcon = actionRowIcons.shop;
  protected readonly unlinkedLabel = $localize`:@@merchantUnlinked:No merchant`;

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly currencyDisplay = input<LedgerCurrencyDisplay>('own', { alias: 'currency-display' });
  readonly visible = input.required<boolean>();
  readonly editable = input(false);
  readonly save = input.required<MerchantSave>();

  protected money(minor: string | undefined, explicit = false): string {
    const currency = this.currency();

    return currency
      ? formatLedgerMoney(minor ?? '0', currency, this.locale, explicit ? 'code' : this.currencyDisplay(), true)
      : '0';
  }

  protected itemQuantity(thousandths: string): string {
    const scaled = BigInt(thousandths);
    const decimal = `${scaled / 1000n}.${(scaled % 1000n).toString().padStart(3, '0')}`;

    // Intl formats a decimal string without first rounding it to a binary floating point number.
    return this.quantityFormat.format(decimal as unknown as number);
  }

  protected purchases(count: number | undefined): string {
    const value = count ?? 0;

    return value === 1
      ? $localize`:@@merchantOnePurchase:1 purchase`
      : $localize`:@@merchantPurchaseCount:${value}:count: purchases`;
  }

  protected selectCurrency(value: string): void {
    const currency = this.directory().currencies.find((code: Currency) => code === value);

    if (currency) {
      this.currency.set(currency);
    }
  }

  protected step(direction: -1 | 1): void {
    const next = direction === -1 ? this.previous() : this.next();

    if (next) {
      this.quarter.set(next);
    }
  }

  protected expenseFragment(id: string): string {
    return this.space() === 'personal' ? id : `expense-${id}`;
  }

  protected linkGroup(group: ReturnType<typeof merchantReviewGroups>[number]): void {
    const merchantId = group.merchant.id;
    const links = group.expenses.map(({ id }) => ({ expenseId: id, merchantId }));

    void this.change({ kind: 'link', links }, [
      group.merchant.name,
      this.purchases(group.purchases),
      this.money(group.amountMinor, true),
    ]);
  }

  protected async change(change: MerchantChange, reviewLines?: readonly string[]): Promise<void> {
    if (!this.editable() || this.busy()) {
      return;
    }

    const expected = this.directory();
    const key = this.pageKey();
    const feedback = (this.space() === 'personal' ? this.personalFeedback : this.householdFeedback)(
      () => this.pageKey() === key,
    );
    const id = change.kind === 'add' ? crypto.randomUUID() : (this.selected()?.id ?? '');
    const commit = () => this.commit(change, id, expected, key, feedback.beforeWrite);

    this.error.set('');
    this.saved.set('');
    this.busy.set(true);

    try {
      const saved = await this.confirmChange(change, commit, reviewLines);

      if (saved) {
        await this.finishChange(change, id, key);
      }
    } catch (error) {
      feedback.reportFailure(() =>
        this.error.set(
          error instanceof Error && error.message === 'merchant_limit'
            ? $localize`:@@merchantLimit:This space or merchant has reached its limit.`
            : $localize`:@@merchantSaveFailed:We couldn’t save your change. Check the latest details and try again.`,
        ),
      );
    } finally {
      this.busy.set(false);
    }
  }

  private detailTitle(): string {
    return this.unlinked() ? this.unlinkedLabel : (this.selected()?.name ?? '');
  }

  private confirmChange(change: MerchantChange, commit: () => Promise<boolean>, reviewLines?: readonly string[]) {
    const requiresApproval = merchantChangeNeedsApproval(change) || change.kind === 'restore';

    return reviewLines !== undefined || requiresApproval
      ? this.confirmation().request(this.confirmationText(change, reviewLines), commit)
      : commit();
  }

  private async finishChange(change: MerchantChange, id: string, key: string): Promise<void> {
    if (this.destroy.destroyed || this.pageKey() !== key) {
      return;
    }

    if (change.kind === 'add' || change.kind === 'edit' || change.kind === 'merge') {
      await this.router.navigate([this.base(), 'detail'], {
        fragment: change.kind === 'merge' ? change.intoMerchantId : id,
        queryParamsHandling: 'preserve',
      });
    }

    if (!this.destroy.destroyed) {
      this.saved.set($localize`:@@merchantSaved:Your change was saved.`);
    }
  }

  private async commit(change: MerchantChange, id: string, expected: Directory, key: string, beforeWrite?: () => void) {
    if (
      !this.editable() ||
      this.directory() !== expected ||
      this.pageKey() !== key ||
      (change.kind === 'edit' && this.editOriginal() !== this.selected())
    ) {
      throw new Error('merchant_conflict');
    }

    await this.save()(change, id, expected, beforeWrite);

    return true;
  }

  private confirmationText(change: MerchantChange, reviewLines: readonly string[] = []) {
    const name = this.selected()?.name ?? '';

    switch (change.kind) {
      case 'archive':
        return {
          title: $localize`:@@merchantArchiveTitle:Archive ${name}:name:?`,
          description: $localize`:@@merchantArchiveEffect:You’ll keep its past expenses. It won’t appear when you choose a merchant.`,
          action: $localize`:@@merchantArchive:Archive merchant`,
          lines: [],
        };
      case 'restore':
        return {
          title: $localize`:@@merchantRestoreTitle:Restore ${name}:name:?`,
          description: $localize`:@@merchantRestoreEffect:You can choose it again. Its past expenses stay linked.`,
          action: $localize`:@@merchantRestore:Restore merchant`,
          lines: [],
        };
      case 'merge': {
        const target = this.destinations().find(({ id }) => id === change.intoMerchantId)?.name ?? '';

        return {
          title: $localize`:@@merchantMergeTitle:Merge into ${target}:name:?`,
          description: $localize`:@@merchantMergeEffect:Expenses, other names and identifications go to ${target}:name:. We’ll archive ${name}:source:. Amounts and items stay the same.`,
          action: $localize`:@@merchantMerge:Merge merchants`,
          lines: [],
        };
      }
      default:
        return {
          title: $localize`:@@merchantLinkTitle:Link these expenses?`,
          description: $localize`:@@merchantLinkEffect:Only the merchant changes. Amounts and items stay the same.`,
          action: $localize`:@@merchantLinkGroup:Link expenses`,
          lines: reviewLines,
        };
    }
  }

  private monthLabel(month: string): string {
    const label = this.monthFormat.format(new Date(`${month}-01T00:00:00Z`));

    return label.charAt(0).toLocaleUpperCase(this.locale) + label.slice(1).replace(/\.$/, '');
  }

  private quarterLabel(quarter: string): string {
    return `${this.monthLabel(quarter)} – ${this.monthLabel(quarterEnd(quarter).slice(0, 7)).toLocaleLowerCase(this.locale)} ${quarter.slice(0, 4)}`;
  }

  private readonly checkRoute = afterRenderEffect({
    write: () => {
      if (!this.visible()) {
        void this.router.navigate(['/', this.space()], { replaceUrl: true, queryParamsHandling: 'preserve' });
      } else if (['edit', 'detail'].includes(this.screen() ?? '') && !this.selected()) {
        void this.router.navigate([this.base()], { replaceUrl: true, queryParamsHandling: 'preserve' });
      }
    },
  });
}
