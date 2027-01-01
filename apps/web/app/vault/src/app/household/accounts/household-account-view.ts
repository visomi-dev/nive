import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  input,
  linkedSignal,
  untracked,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { formatMoney, parseMoney } from '@nive/finance';
import {
  changeHouseholdLedger,
  HouseholdStorageLimit,
  type HouseholdAccount,
  householdAccountBalances,
  householdSharedAccountSchema,
  type HouseholdChange,
  type HouseholdTransfer,
} from '@nive/household';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { MoreOptions } from '@nive/web-angular/shared/more-options/more-options';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Card, Field, Heading, Input, Link, LinkButton, Text } from '@nive/web-angular/ui';

import { injectFinanceSaveFeedback } from '../../finance/finance-save-notice';
import { HouseholdSaveDeferred } from '../../db/vault-contracts';
import { isSyncConflict } from '../../db/vault-sync-conflict';
import { LedgerDay } from '../../finance/personal/ledger-day';
import { LedgerDate, formatLedgerMoney } from '../../finance/personal/ledger-view';
import { WorkspaceBackLink } from '../../shared/workspace-back-link';
import { HouseholdAccountPicker } from '../account-picker/account-picker';
import { HouseholdStore } from '../household-store';
import { householdStorageLimitMessage } from '../ledger/household-capacity-message';
import { householdEntryValidationError } from '../ledger/household-entry-form';

type TransferEditor = { id: string; original?: HouseholdTransfer };

@Component({
  selector: 'app-household-account-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ActionRow,
    Button,
    Card,
    Field,
    Heading,
    HouseholdAccountPicker,
    Input,
    LedgerDate,
    Link,
    LinkButton,
    MoreOptions,
    NavigationHeading,
    RouterLink,
    Text,
    WorkspaceBackLink,
  ],
  templateUrl: './household-account-view.html',
})
export class HouseholdAccountView {
  private readonly locale = inject(LOCALE_ID);
  private readonly router = inject(Router);

  readonly screen = input.required<string>();
  readonly fragment = input<string | null>(null);
  private readonly routeKey = computed(() => ({ screen: this.screen(), id: this.fragment() }));
  private readonly focusRevision = linkedSignal({ source: this.routeKey, computation: () => 0 });

  private readonly detailTitle = viewChild<ElementRef<HTMLElement>>('detailTitle');
  private readonly editorTitle = viewChild<ElementRef<HTMLElement>>('editorTitle');

  protected readonly store = inject(HouseholdStore);
  private readonly saveFeedback = injectFinanceSaveFeedback('household', () => Boolean(this.store.ledger()));

  protected readonly today = inject(LedgerDay).today;

  protected readonly initialAccount = linkedSignal({
    source: this.routeKey,
    computation: () => untracked(() => this.account()),
  });
  protected readonly error = linkedSignal({ source: this.routeKey, computation: () => '' });
  protected readonly transfer = linkedSignal({ source: this.routeKey, computation: (): TransferEditor | null => null });
  protected readonly archiveReview = linkedSignal({ source: this.routeKey, computation: () => false });
  protected readonly voidReview = linkedSignal({
    source: this.routeKey,
    computation: (): HouseholdTransfer | null => null,
  });

  protected readonly accounts = computed(() => this.store.ledger()?.accounts ?? []);
  protected readonly account = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? householdAccountBalances(ledger).find(({ id }) => id === this.fragment()) : undefined;
  });
  protected readonly openingLabel = computed(() =>
    this.screen() === 'accounts/add'
      ? $localize`:@@householdAccountOpeningToday:Balance on opening date`
      : $localize`:@@householdAccountOpeningAmount:Opening balance`,
  );
  protected readonly currency = computed(() => this.store.ledger()?.currency);
  protected readonly editors = computed(() => this.screen() === 'accounts/add' || this.screen() === 'accounts/edit');
  protected readonly otherAccounts = computed(() => this.accounts().filter(({ id }) => id !== this.account()?.id));
  protected readonly canTransfer = computed(
    () => !this.account()?.archived && this.otherAccounts().some(({ archived }) => !archived),
  );
  protected readonly movements = computed(() => {
    const ledger = this.store.ledger();
    const account = this.account();

    if (!ledger || !account) {
      return [];
    }

    return [
      ...ledger.expenses.flatMap((entry) =>
        entry.accountId === account.id
          ? [{ entry, label: entry.description, incoming: false, transfer: undefined }]
          : [],
      ),
      ...ledger.contributions.flatMap((entry) =>
        entry.accountId === account.id
          ? [
              {
                entry,
                label: entry.note?.length ? entry.note : $localize`:@@householdContributionEntry:Contribution`,
                incoming: true,
                transfer: undefined,
              },
            ]
          : [],
      ),
      ...(ledger.transfers ?? []).flatMap((entry) => {
        const incoming = entry.toAccountId === account.id;

        if (!incoming && entry.fromAccountId !== account.id) {
          return [];
        }

        const peerId = incoming ? entry.fromAccountId : entry.toAccountId;
        const peer = this.accounts().find(({ id }) => id === peerId)?.name ?? '';
        const label = incoming
          ? $localize`:@@householdTransferFrom:From ${peer}:account:`
          : $localize`:@@householdTransferTo:To ${peer}:account:`;

        return [{ entry, label, incoming, transfer: entry }];
      }),
    ].sort((left, right) => right.entry.date.localeCompare(left.entry.date));
  });

  protected readonly fromLabel = $localize`:@@householdTransferFromLabel:From account`;
  protected readonly toLabel = $localize`:@@householdTransferToLabel:To account`;
  protected readonly chooseAccount = $localize`:@@householdTransferChoose:Choose an account`;

  protected transferOptionsLabel(label: string, amount: string): string {
    return $localize`:@@householdTransferOptions:More options for transfer (${label}:direction:, ${amount}:amount:)`;
  }

  protected money(minor: string): string {
    const currency = this.currency();

    return currency ? formatLedgerMoney(minor, currency, this.locale, 'own', true) : '';
  }

  protected amount(minor: string): string {
    const currency = this.currency();

    return currency ? formatMoney(minor, currency) : '';
  }

  protected openTransfer(original?: HouseholdTransfer): void {
    this.error.set('');
    this.archiveReview.set(false);
    this.voidReview.set(null);
    this.transfer.set({ id: original?.id ?? crypto.randomUUID(), original });
  }

  protected cancelTransfer(): void {
    this.transfer.set(null);
    this.error.set('');
    this.focusRevision.update((value) => value + 1);
  }

  protected async saveAccount(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();
    const fields = new FormData(form);
    const original = this.initialAccount();
    const id = original?.id ?? crypto.randomUUID();

    const saved = await this.save(() => {
      const parsed = householdSharedAccountSchema.safeParse({
        id,
        archived: original?.archived ?? false,
        name: fields.get('name'),
        openingMinor: this.readAmount(fields),
        openingDate: fields.get('date'),
      });

      if (!parsed.success) {
        throw new Error('household_account_invalid');
      }

      const { archived: _archived, ...value } = parsed.data;

      return original ? { kind: 'edit-account', value } : { kind: 'add-account', value };
    }, original);

    if (saved) {
      await this.router.navigate(['/household/accounts/detail'], {
        fragment: id,
        queryParamsHandling: 'preserve',
        replaceUrl: true,
      });
    }
  }

  protected reviewArchive(): void {
    this.error.set('');
    this.archiveReview.set(true);
  }

  protected cancelReview(): void {
    this.archiveReview.set(false);
    this.voidReview.set(null);
    this.error.set('');
    this.focusRevision.update((value) => value + 1);
  }

  protected async archive(): Promise<void> {
    const account = this.account();

    if (!account) {
      return;
    }

    const saved = await this.save(() => ({ kind: 'archive-account', id: account.id }), account);

    if (!saved) {
      return;
    }

    this.archiveReview.set(false);
    this.focusRevision.update((value) => value + 1);
  }

  protected async saveTransfer(event: Event, form: HTMLFormElement, editor: TransferEditor): Promise<void> {
    event.preventDefault();
    const account = this.account();

    if (!account) {
      return;
    }

    const fields = new FormData(form);
    const original = editor.original;
    const receiving = String(fields.get('toAccountId') ?? '');
    const sending = original ? String(fields.get('fromAccountId') ?? '') : account.id;

    const saved = await this.save(
      () => {
        const amountMinor = this.readAmount(fields);

        if (BigInt(amountMinor) <= 0n) {
          throw new Error('amount_invalid');
        }

        const value = {
          id: editor.id,
          fromAccountId: sending,
          toAccountId: receiving,
          amountMinor,
          date: String(fields.get('date') ?? ''),
          note: String(fields.get('note') ?? '').trim() || undefined,
        };

        return original ? { kind: 'edit-transfer', value } : { kind: 'add-transfer', value };
      },
      undefined,
      original,
    );

    if (saved) {
      this.cancelTransfer();
    }
  }

  protected async voidTransfer(original: HouseholdTransfer): Promise<void> {
    const saved = await this.save(() => ({ kind: 'void-transfer', id: original.id }), undefined, original);

    if (!saved) {
      return;
    }

    this.voidReview.set(null);
    this.focusRevision.update((value) => value + 1);
  }

  protected reviewVoid(entry: HouseholdTransfer): void {
    this.error.set('');
    this.transfer.set(null);
    this.archiveReview.set(false);
    this.voidReview.set(entry);
  }

  private readAmount(fields: FormData): string {
    const currency = this.currency();

    if (!currency) {
      throw new Error('amount_invalid');
    }

    try {
      return parseMoney(
        String(fields.get('amount') ?? '')
          .trim()
          .replace(',', '.'),
        currency,
      );
    } catch {
      throw new Error('amount_invalid');
    }
  }

  private async save(
    build: () => HouseholdChange,
    account?: HouseholdAccount,
    transfer?: HouseholdTransfer,
  ): Promise<boolean> {
    if (!this.store.canSave()) {
      return false;
    }

    this.error.set('');
    const feedback = this.saveFeedback();

    try {
      const change = build();

      await this.store.save(
        (ledger) => {
          if (
            !ledger ||
            !this.accountMatches(ledger.accounts, account) ||
            (transfer &&
              JSON.stringify(ledger.transfers?.find(({ id }) => id === transfer.id)) !== JSON.stringify(transfer))
          ) {
            throw new Error('household_ledger_changed');
          }

          return changeHouseholdLedger(ledger, change);
        },
        undefined,
        feedback.beforeWrite,
      );

      return true;
    } catch (error) {
      feedback.reportFailure(() => this.error.set(this.saveError(error)));

      return false;
    }
  }

  private accountMatches(accounts?: HouseholdAccount[], original?: HouseholdAccount): boolean {
    if (!original) {
      return true;
    }

    const latest = accounts?.find(({ id }) => id === original.id);

    return (
      original.name === latest?.name &&
      original.openingDate === latest.openingDate &&
      original.openingMinor === latest.openingMinor &&
      original.archived === latest.archived
    );
  }

  private saveError(error: unknown): string {
    if (error instanceof HouseholdStorageLimit) {
      return householdStorageLimitMessage();
    }

    if (error instanceof HouseholdSaveDeferred) {
      return $localize`:@@householdPurchasePending:Check the sync status before trying again.`;
    }

    if (
      this.screen() === 'accounts/edit' &&
      error instanceof Error &&
      error.message === 'household_account_before_opening'
    ) {
      return $localize`:@@householdAccountOpeningAfterEntry:Choose an opening date on or before the first transaction.`;
    }

    const specific = householdEntryValidationError(error);

    if (specific) {
      return specific;
    }

    if (isSyncConflict(error) || (error instanceof Error && error.message === 'household_ledger_changed')) {
      return $localize`:@@householdSaveConflict:Your Household changed. Review the synced entries before saving again.`;
    }

    return $localize`:@@householdAccountSaveFailed:We couldn’t save your change. Try again.`;
  }

  private readonly focusEditor = afterRenderEffect(() => this.editorTitle()?.nativeElement.focus());

  private readonly restoreFocus = afterRenderEffect(() => {
    if (this.focusRevision()) {
      untracked(() => this.detailTitle()?.nativeElement.focus());
    }
  });
}
