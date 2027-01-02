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
import { Button, Card, Heading, Text } from '@nive/web-angular/ui';

import { isPersonal, reviewKeptLedger, type ReviewRow, type ReviewValue } from '../../db/kept-ledger-changes';
import { VaultWorkspace } from '../../db/vault-workspace';
import { LedgerConfirmation } from '../../finance/personal/ledger-confirmation';
import { formatLedgerDate, formatLedgerMoney, ledgerCurrencyDisplay } from '../../finance/personal/ledger-view';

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

  protected readonly unknown = this.resource.batchOutcomeUnknown;
  protected readonly quota = this.resource.syncQuotaRejected;
  protected readonly canReview = computed(
    () =>
      Boolean(this.summary()?.supported) && !this.unknown() && !this.quota() && !this.resource.pinRecoveryConflict(),
  );

  protected readonly competingSave = this.resource.competingSave;
  protected readonly conflict = this.resource.conflict;
  protected readonly busy = this.workspace.busy;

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

      await this.confirmation().request(
        {
          title: $localize`:@@keptChangeReviewTitle:Review your change`,
          description: this.reviewDescription(Boolean(review.next), Boolean(review.oversized)),
          lines: this.reviewLines(review.rows),
          action:
            review.rows.length > 1
              ? $localize`:@@keptChangeSaveSeveral:Save changes`
              : $localize`:@@keptChangeSaveOne:Save change`,
          readOnly: !review.next,
          touchTargets: true,
        },
        async () => {
          const reviewedMembers = await this.currentMembers();

          await this.workspace.reapplyConflict(review, reviewedMembers);

          this.status.set(
            this.resource.synchronized()
              ? $localize`:@@keptChangeSaved:Reviewed changes saved.`
              : $localize`:@@keptChangeWaiting:Your change is still on this device, waiting to sync.`,
          );
        },
      );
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
    const lines = this.summary()?.rows.map((row) => this.short(row)) ?? [];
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

  private money(value: ReviewValue): string {
    const copy = this.resource.keptLedgerCopy();
    const base = copy && isPersonal(copy.base) ? copy.base : undefined;
    const proposalCurrencies =
      copy && isPersonal(copy.proposal) ? copy.proposal.accounts.map(({ currency }) => currency) : [];
    const display = ledgerCurrencyDisplay(base, proposalCurrencies);

    return value.currency ? formatLedgerMoney(value.amount, value.currency, this.locale, display) : value.amount;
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

    return [amount, date, value.label, accounts, value.member, value.category].filter(Boolean).join(' · ');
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

        return [
          heading,
          $localize`:@@keptChangeCurrent:Now: ${current}:entry:`,
          $localize`:@@keptChangeProposed:Your change: ${proposed}:entry:`,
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

  private reviewDescription(canApply: boolean, oversized: boolean) {
    if (canApply) {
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
