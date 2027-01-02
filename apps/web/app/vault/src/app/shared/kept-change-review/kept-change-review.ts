import {
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  input,
  LOCALE_ID,
  signal,
  viewChild,
  afterRenderEffect,
} from '@angular/core';
import { canonicalFinanceInput } from '@nive/finance';
import { Button, Card, Heading, Text } from '@nive/web-angular/ui';

import { startingBalanceChanges } from '../../db/kept-balance-import';
import {
  hasNewImportReceipt,
  isPersonal,
  reviewKeptLedger,
  type ReviewRow,
  type ReviewValue,
} from '../../db/kept-ledger-changes';
import { isSyncConflict } from '../../db/vault-sync-conflict';
import { VaultWorkspace } from '../../db/vault-workspace';
import { LedgerConfirmation } from '../../finance/personal/ledger-confirmation';
import { formatLedgerDate, formatLedgerMoney, ledgerCurrencyDisplay } from '../../finance/personal/ledger-view';

type ChangeReview = NonNullable<Awaited<ReturnType<VaultWorkspace['reviewConflict']>>>;

@Component({
  selector: 'app-kept-change-review',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Card, Heading, Text, LedgerConfirmation],
  templateUrl: './kept-change-review.html',
  host: { class: 'contents' },
})
export class KeptChangeReview {
  private readonly workspace = inject(VaultWorkspace);
  private readonly locale = inject(LOCALE_ID);

  private readonly confirmation = viewChild.required(LedgerConfirmation);

  private readonly resource = this.workspace.privateResource;
  private readonly result = viewChild.required<ElementRef<HTMLElement>>('result');
  private readonly notice = viewChild<ElementRef<HTMLElement>>('notice');

  protected readonly status = signal('');
  protected readonly opening = signal(false);

  readonly memberIds = input<readonly string[]>();

  protected readonly summary = computed(() => {
    const copy = this.resource.keptLedgerCopy();

    return copy && reviewKeptLedger(copy, copy.base, this.memberIds());
  });
  protected readonly keptBalanceImport = computed(() => Boolean(this.resource.keptLedgerCopy()?.balanceImport));

  protected readonly unknown = this.resource.batchOutcomeUnknown;
  protected readonly quota = this.resource.syncQuotaRejected;
  protected readonly canReview = computed(() => {
    const copy = this.resource.keptLedgerCopy();

    return (
      (Boolean(this.summary()?.supported) || Boolean(copy && hasNewImportReceipt(copy.base, copy.proposal))) &&
      !this.unknown() &&
      !this.quota() &&
      !this.resource.pinRecoveryConflict()
    );
  });

  protected readonly competingSave = this.resource.competingSave;
  protected readonly conflict = this.resource.conflict;
  protected readonly busy = this.workspace.busy;

  readonly hasFeedback = computed(() => this.conflict() || Boolean(this.status()));

  readonly refreshMembers = input<() => Promise<readonly string[] | undefined>>();

  protected short(row: ReviewRow): string {
    const value = row.kind === 'remove' ? row.before : row.proposed;

    if (!value) {
      return $localize`:@@keptChangeMovement:Transaction`;
    }

    const amount = this.money(value);
    const detail = value.label ? $localize`:@@keptChangeAt:${amount}:amount: at ${value.label}:description:` : amount;

    return this.operationLabel(row.kind, value, detail);
  }

  protected async review() {
    if (this.opening()) {
      return;
    }

    this.opening.set(true);
    this.status.set('');

    try {
      const memberIds = await this.currentMembers();
      const review = await this.workspace.reviewConflict(memberIds);

      if (!review) {
        this.status.set(
          $localize`:@@keptChangeReviewUnavailable:We couldn’t check your change. Your copy is still here.`,
        );

        return;
      }

      this.opening.set(false);

      await this.reviewAndSave(review);
    } catch {
      this.status.set(
        this.resource.pending() && !this.conflict()
          ? $localize`:@@keptChangeWaiting:Your change is still on this device, waiting to sync.`
          : $localize`:@@keptChangeRetryFailed:We couldn’t save your change. Your copy is still here.`,
      );
    } finally {
      this.opening.set(false);
    }
  }

  protected async discard() {
    const copy = this.resource.keptLedgerCopy();
    const lines = [
      ...(this.summary()?.rows.map((row) => this.short(row)) ?? []),
      ...(copy ? this.startingBalanceLines(copy) : []),
    ];
    const result = await this.confirmation().request(
      {
        title: $localize`:@@keptChangeDiscardTitle:Discard your local copy?`,
        description: this.unknown()
          ? $localize`:@@keptChangeDiscardUnknown:This change may already be saved. Discard removes your local copy.`
          : $localize`:@@keptChangeDiscardHelp:You’ll lose the changes kept on this device.`,
        lines,
        action: $localize`:@@keptChangeDiscard:Discard`,
        destructive: true,
        touchTargets: true,
      },
      async () => {
        await this.workspace.discardConflict();

        return !this.conflict();
      },
    );

    if (result) {
      this.status.set($localize`:@@keptChangeDiscarded:Local copy discarded.`);
    }
  }

  private async reviewAndSave(initial: ChangeReview) {
    let review = initial;
    const confirmation = this.confirmation();

    await confirmation.request(this.reviewPrompt(review), async () => {
      const memberIds = await this.currentMembers();

      try {
        await this.workspace.reapplyConflict(review, memberIds);
      } catch (error) {
        if (!review.useMine || !isSyncConflict(error)) {
          throw error;
        }

        const fresh = await this.workspace.reviewConflict(memberIds);

        review = fresh ?? { ...review, next: undefined };
        confirmation.refresh(this.reviewPrompt(review, true));

        return;
      }

      if (review.useMine && this.conflict() && this.competingSave()) {
        const fresh = await this.workspace.reviewConflict(memberIds);

        review = fresh ?? { ...review, next: undefined };
        confirmation.refresh(this.reviewPrompt(review, true));

        return;
      }

      this.status.set(
        this.resource.synchronized()
          ? $localize`:@@keptChangeSaved:Reviewed changes saved.`
          : $localize`:@@keptChangeWaiting:Your change is still on this device, waiting to sync.`,
      );
    });
  }

  private reviewPrompt(review: ChangeReview, refreshed = false) {
    const pending = review.rows.filter(({ issue }) => issue !== 'present');
    const several = pending.length > 1;
    const useMine = review.useMine && Boolean(review.next);
    const alreadySaved = review.copy.balanceImport && review.next === review.ledger;
    const copy =
      review.copy.balanceImport && review.next
        ? { ...review.copy, base: review.ledger, proposal: review.next }
        : review.copy;

    return {
      title: $localize`:@@keptChangeReviewTitle:Review your change`,
      description: useMine ? this.overwriteDescription(pending, several) : this.reviewDescription(review),
      status: refreshed ? $localize`:@@keptChangeChangedAgain:It changed again. Review it again.` : undefined,
      lines: [...this.reviewLines(review.rows), ...this.startingBalanceLines(copy), ...this.pendingInvoiceLines(copy)],
      action: alreadySaved ? $localize`:@@keptChangeDiscard:Discard` : this.saveLabel(useMine, several),
      cancelAction: useMine ? $localize`:@@keptChangeCloseReview:Close review` : undefined,
      readOnly: !review.next,
      touchTargets: true,
    };
  }

  private startingBalanceLines({ base, proposal, balanceImport }: ChangeReview['copy']): string[] {
    if (!isPersonal(base) || !isPersonal(proposal) || !hasNewImportReceipt(base, proposal)) {
      return [];
    }

    return startingBalanceChanges(base, proposal, balanceImport).map(({ name, currency, before, after }) => {
      const previous = this.money({ amount: before, currency });
      const proposed = this.money({ amount: after, currency });

      return $localize`:@@keptImportStartingBalance:${name}:account: · Starting balance ${previous}:before: → ${proposed}:after:`;
    });
  }

  private pendingInvoiceLines(copy: ChangeReview['copy']): string[] {
    if (!isPersonal(copy.base) || !isPersonal(copy.proposal)) {
      return [];
    }

    const before = new Map(copy.base.pendingCfdi?.map((invoice) => [invoice.uuid, canonicalFinanceInput(invoice)]));

    return (copy.proposal.pendingCfdi ?? [])
      .filter((invoice) => before.get(invoice.uuid) !== canonicalFinanceInput(invoice))
      .map(({ note, date, amountMinor, currency }) => {
        const amount = this.money({ amount: amountMinor, currency });
        const issued = formatLedgerDate(date, this.locale);

        return $localize`:@@keptChangePendingInvoice:Pending invoice · ${note}:invoice: · ${amount}:amount: · ${issued}:date:`;
      });
  }

  private saveLabel(useMine: boolean, several: boolean) {
    if (useMine) {
      return several
        ? $localize`:@@keptChangeUseMineSeveral:Use my changes`
        : $localize`:@@keptChangeUseMineOne:Use my change`;
    }

    return several ? $localize`:@@keptChangeSaveSeveral:Save changes` : $localize`:@@keptChangeSaveOne:Save change`;
  }

  private money({ amount, currency }: Pick<ReviewValue, 'amount' | 'currency'>): string {
    const copy = this.resource.keptLedgerCopy();
    const base = copy && isPersonal(copy.base) ? copy.base : undefined;
    const proposalCurrencies =
      copy && isPersonal(copy.proposal) ? copy.proposal.accounts.map((account) => account.currency) : [];
    const display = ledgerCurrencyDisplay(base, proposalCurrencies);

    return currency ? formatLedgerMoney(amount, currency, this.locale, display) : amount;
  }

  private operationLabel(action: ReviewRow['kind'], value: ReviewValue, detail: string): string {
    const kind = this.entryName(value.kind);

    switch (action) {
      case 'add':
        return $localize`:@@keptChangeAddEntry:Add ${kind}:kind:: ${detail}:detail:`;
      case 'edit':
        return $localize`:@@keptChangeEditEntry:Change ${kind}:kind:: ${detail}:detail:`;
      case 'remove':
        return $localize`:@@keptChangeRemoveEntry:Remove ${kind}:kind:: ${detail}:detail:`;
    }
  }

  private entryName(kind: ReviewValue['kind']): string {
    switch (kind) {
      case 'expense':
        return $localize`:@@keptChangeExpense:expense`;
      case 'income':
        return $localize`:@@keptChangeIncome:income`;
      case 'transfer':
        return $localize`:@@keptChangeTransfer:transfer`;
      case 'contribution':
        return $localize`:@@keptChangeContribution:contribution`;
    }
  }

  private details(value?: ReviewValue): string {
    if (!value) {
      return $localize`:@@keptChangeNoEntry:No entry`;
    }

    if (value.voided) {
      return $localize`:@@keptChangeRemoved:Removed`;
    }

    const amount = this.money(value);
    const date = formatLedgerDate(value.date, this.locale);
    const accounts = value.destination ? [value.account, value.destination].filter(Boolean).join(' → ') : value.account;

    const account = accounts && $localize`:@@keptChangeReviewAccount:Account: ${accounts}:name:`;
    const member = value.member && $localize`:@@keptChangeReviewMember:Member: ${value.member}:name:`;
    const category = value.category && $localize`:@@keptChangeReviewCategory:Category: ${value.category}:name:`;

    return [amount, date, value.label, account, member, category].filter(Boolean).join(' · ');
  }

  private reviewLines(rows: readonly ReviewRow[]): string[] {
    return rows.flatMap((row) => {
      const proposed = this.details(row.proposed);

      if (row.issue === 'present') {
        return [$localize`:@@keptChangeAlreadySaved:Already saved · ${proposed}:entry:`];
      }

      if (row.issue === 'changed' || row.issue === 'unavailable') {
        const heading =
          row.issue === 'changed'
            ? $localize`:@@keptChangeSinceEdit:Changed since you edited it`
            : $localize`:@@keptChangeReferenceMissing:This entry can’t be applied again`;
        const current = this.details(row.current);
        const now = row.current && !row.current.voided ? `${this.entryName(row.current.kind)} · ${current}` : current;
        const proposal =
          row.proposed && !row.proposed.voided ? `${this.entryName(row.proposed.kind)} · ${proposed}` : proposed;

        return [
          heading,
          $localize`:@@keptChangeCurrent:Now: ${now}:entry:`,
          row.kind === 'remove' && row.current
            ? $localize`:@@keptChangeProposedRemoval:Your change: ${this.operationLabel('remove', row.current, current)}:entry:`
            : $localize`:@@keptChangeProposed:Your change: ${proposal}:entry:`,
          ...this.overwriteExplanation(row),
        ];
      }

      if (row.kind === 'edit' && row.proposed) {
        const before = this.details(row.before);

        return [
          this.operationLabel('edit', row.proposed, proposed),
          $localize`:@@keptChangePrevious:Before: ${before}:entry:`,
        ];
      }

      const value = row.kind === 'remove' ? row.before : row.proposed;

      return value ? [this.operationLabel(row.kind, value, this.details(value))] : [this.short(row)];
    });
  }

  private overwriteExplanation(row: ReviewRow) {
    switch (row.overwriteBlocked) {
      case 'missing':
        return [$localize`:@@keptChangeOverwriteMissing:This entry was removed or is unavailable.`];
      case 'reference':
        return [$localize`:@@keptChangeOverwriteReference:An account or member needed by this entry is unavailable.`];
      case 'details':
        return [$localize`:@@keptChangeOverwriteDetails:This entry has details that can’t be replaced here.`];
      default:
        return [];
    }
  }

  private overwriteDescription(pending: readonly ReviewRow[], several: boolean) {
    if (pending.some(({ issue }) => issue !== 'changed')) {
      return $localize`:@@keptChangeOverwriteMixed:We’ll save the changes shown here, replacing what’s saved now where needed.`;
    }

    return several
      ? $localize`:@@keptChangeOverwriteSeveral:Your changes will replace what’s saved now.`
      : $localize`:@@keptChangeOverwriteHelp:Your change will replace what’s saved now.`;
  }

  private reviewDescription({ copy, ledger, next, oversized }: ChangeReview) {
    if (copy.balanceImport && next === ledger) {
      return $localize`:@@importAlreadyApplied:These transactions are already in your data.`;
    }

    if (next) {
      return $localize`:@@keptChangeReviewHelp:Check what will change before saving.`;
    }

    return oversized
      ? $localize`:@@keptChangeTooLarge:This change is too large to apply again here. Your copy is still available.`
      : $localize`:@@keptChangeBlocked:Keep your copy for reference, or discard it to edit your synced data.`;
  }

  private async currentMembers() {
    const refresh = this.refreshMembers();

    return refresh ? refresh() : this.memberIds();
  }

  private readonly focusNotice = afterRenderEffect({
    write: () => {
      const notice = this.notice();

      if (!notice) {
        return;
      }

      this.status.set('');
      notice.nativeElement.focus();
    },
  });

  private readonly restoreFocus = afterRenderEffect({
    write: () => {
      if (this.status() && !this.conflict() && !this.confirmation().pending()) {
        this.result().nativeElement.focus();
      }
    },
  });
}
