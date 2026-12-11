import { Component, computed, input, linkedSignal, output, resource, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  accountInput,
  applyImportDecisions,
  budgetLinePeriod,
  categorySpending,
  classifyImportReconciliation,
  currency,
  DuplicateImportReferenceError,
  formatMoney,
  hasImportEffects,
  importReconciliationTargets,
  parseMoney,
  positiveMinor,
  validateImportReconciliation,
  type Currency,
  type ImportGroup,
  type ImportReconciliationDecision,
  type ImportReconciliationPlan,
  type ImportReconciliationRow,
  type ImportReconciliationRowOptions,
  type ImportReconciliationTarget,
  type ImportRow,
  type Ledger,
} from '@nive/finance';

import { Button, Card, Input, Select } from '../../../ui';

type DraftRow = {
  id: string;
  original: ImportRow;
  amount: string;
  code: Currency | '';
  date: string;
  kind: ImportRow['kind'];
  category: string;
  note: string;
  confirmed: boolean;
  choice: string;
};

export type ReviewedImportAccount = {
  accountId: string | null;
  group: ImportGroup;
  rows: ImportReconciliationRow[];
};

@Component({
  selector: 'app-import-account',
  imports: [FormsModule, Button, Card, Input, Select],
  templateUrl: './import-account.html',
})
export class ImportAccount {
  private readonly edits = signal(0);

  readonly before = input.required<Ledger>();
  protected readonly accounts = computed(() => this.before().accounts.filter(({ archived }) => !archived));

  readonly group = input.required<ImportGroup>();
  protected readonly account = linkedSignal(() => {
    const proposed = this.group().account;
    const existing = this.accounts();

    if (proposed && 'id' in proposed) {
      return existing.find((item) => item.id === proposed.id)?.id ?? '';
    }

    const matches = existing.filter((item) => item.name === proposed?.name && item.currency === proposed.currency);

    if (matches.length === 1) {
      return matches[0].id;
    }

    return proposed && matches.length === 0 ? 'new' : '';
  });
  protected readonly draft = linkedSignal(() => {
    const batch = this.group();
    const account = batch.account && 'name' in batch.account ? batch.account : null;
    const code: Currency | '' = account?.currency ?? '';

    return {
      id: crypto.randomUUID(),
      name: account?.name ?? '',
      code,
      opening:
        account?.currency && account.openingMinor !== null ? formatMoney(account.openingMinor, account.currency) : '',
      budgets: batch.budgets.map((line) => ({
        ...line,
        periodKind: line.periodKind ?? 'monthly',
        include: true,
        months: line.basisMonths.join(', '),
      })),
      rows: batch.rows.map((original): DraftRow => ({
        id: crypto.randomUUID(),
        original,
        date: original.date ?? '',
        code: original.currency ?? '',
        amount: original.amountMinor && original.currency ? formatMoney(original.amountMinor, original.currency) : '',
        category: original.category ?? '',
        note: original.note,
        kind: original.kind,
        confirmed: false,
        choice: '',
      })),
    };
  });
  protected readonly displayedRows = linkedSignal({
    source: () => this.matched(),
    computation: (plan, previous): ImportReconciliationRow[] => plan?.rows ?? previous?.value ?? [],
  });
  protected readonly preview = signal<{ plan: ReviewedImportAccount; after: Ledger } | null>(null);
  protected readonly invalid = signal(false);
  protected readonly repeatedReference = signal<string | null>(null);
  protected readonly reviewing = signal(false);

  protected readonly classification = resource({
    params: () => {
      this.edits();
      const batch = { requestId: this.request(), groups: [this.groupValue()] };

      return { before: this.before(), batch, options: this.options() };
    },
    loader: ({ params: { before, batch, options } }) => classifyImportReconciliation(before, batch, options),
  });
  protected readonly matched = computed(() => (this.classification.hasValue() ? this.classification.value() : null));
  protected readonly targets = computed(() => {
    const plan = this.matched();

    return plan ? importReconciliationTargets(this.before(), plan) : [];
  });
  protected readonly replayOnly = computed(
    () => this.displayedRows().length > 0 && this.displayedRows().every(({ recordedOutcome }) => recordedOutcome),
  );

  protected readonly positive = positiveMinor;
  protected readonly currencies = currency.options;
  protected readonly format = formatMoney;
  protected readonly spending = categorySpending;
  protected readonly budgetPeriod = budgetLinePeriod;
  protected readonly reasons: Record<ImportReconciliationRow['reason'], string> = {
    new: $localize`:@@importReasonNew:New movement`,
    recorded_bank_reference: $localize`:@@importReasonBankRecorded:Bank reference already recorded for this account and movement type`,
    voided_bank_reference: $localize`:@@importReasonVoided:This bank reference appears only on voided movements. Choose whether to add or skip this row.`,
    recorded_cfdi_reference: $localize`:@@importReasonInvoiceRecorded:Invoice reference already recorded`,
    voided_cfdi_reference: $localize`:@@importReasonInvoiceVoided:This invoice reference appears only on voided movements. Confirm settlement to add this row, or skip it.`,
    repeated_reference: $localize`:@@importReasonRepeated:Reference repeated in this batch`,
    possible_match: $localize`:@@importReasonMatch:Possible match with an existing movement`,
    historical_match: $localize`:@@importReasonHistory:Matches an earlier version of a movement`,
    competing_match: $localize`:@@importReasonCompeting:Another row in this batch may claim the same movement`,
    cfdi_evidence: $localize`:@@importReasonInvoice:Link the invoice to a payment, confirm settlement to add a movement, or skip it.`,
    account_unavailable: $localize`:@@importReasonAccount:Choose an active destination account or complete the new account details.`,
    currency_mismatch: $localize`:@@importReasonCurrency:The row and destination account have different currencies.`,
    incomplete: $localize`:@@importReasonIncomplete:Complete and confirm the source values before adding or linking.`,
    replay: $localize`:@@importReasonReplay:Already imported`,
  };

  readonly request = input.required<string>();
  readonly options = input.required<ImportReconciliationRowOptions[]>();
  readonly busy = input(false);
  readonly reviewed = output<ReviewedImportAccount | null>();

  protected sourceLabel(row: ImportRow): string {
    const source = row.source;

    return [
      source.format.toUpperCase(),
      source.document,
      source.sheet,
      source.row ? `${$localize`:@@importRowLabel:Row`} ${source.row}` : '',
      source.page ? `${$localize`:@@importPageLabel:Page`} ${source.page}` : '',
      source.reference,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  protected candidates(entry: ImportReconciliationRow, plan: ImportReconciliationPlan) {
    const pending = this.draft().rows;
    const posted = new Set(
      plan.rowOptions.flatMap(({ position, movementId }) => {
        const row = plan.rows[position.row - 1];

        return movementId && this.choice(pending[position.row - 1], row) === 'post' ? [movementId] : [];
      }),
    );

    return this.targets().filter(
      ({ id }) =>
        entry.candidateIds.includes(id) && (posted.has(id) || this.before().movements.some((m) => m.id === id)),
    );
  }

  protected targetLabel({ date, note, bankReferences, cfdiReferences }: ImportReconciliationTarget): string {
    const bank = $localize`:@@importBankReference:Bank reference`;
    const cfdi = $localize`:@@importCfdiUuid:CFDI UUID`;

    return [
      date,
      note,
      ...(bankReferences ?? []).map((reference) => `${bank} ${reference}`),
      ...(cfdiReferences ?? []).map((reference) => `${cfdi} ${reference}`),
    ]
      .filter(Boolean)
      .join(' · ');
  }

  protected choice(row: DraftRow, entry: ImportReconciliationRow): string {
    const postOrSkip = row.choice === 'post' || row.choice === 'skip';
    const allowed = postOrSkip
      ? entry.allowedChoices.some((action) => action === row.choice)
      : entry.candidateIds.includes(row.choice);

    if (allowed) {
      return row.choice;
    }

    return entry.decision?.action ?? '';
  }

  protected displayMinor(amount: string): string {
    const code =
      this.account() === 'new' ? this.draft().code : this.accounts().find(({ id }) => id === this.account())?.currency;

    return code ? `${code} ${formatMoney(amount, code)}` : amount;
  }

  protected async review(event: Event): Promise<void> {
    event.preventDefault();
    const plan = this.matched();

    if (!event.isTrusted || !plan || this.reviewing() || this.busy()) {
      return;
    }

    this.invalid.set(false);
    this.repeatedReference.set(null);
    this.reviewing.set(true);

    try {
      const draft = this.draft();
      const before = this.before();
      const destination = this.account() === 'new' ? draft.id : this.account();
      const group: ImportGroup = {
        ...plan.batch.groups[0],
        budgets: draft.budgets
          .filter((line) => line.include)
          .map(({ month, periodKind, periodStart, category, limitMinor, months }) => ({
            month,
            periodKind: periodStart === undefined ? undefined : periodKind,
            periodStart,
            category,
            limitMinor,
            basisMonths: this.basis(months),
          })),
      };

      const approved = await validateImportReconciliation(before, {
        ...plan,
        batch: { ...plan.batch, groups: [group] },
        rows: plan.rows.map((entry, index) => ({
          ...entry,
          decision: this.decision(draft.rows[index], entry),
        })),
      });
      const accountId = hasImportEffects(approved, 1) && group.account ? destination || null : null;
      const { ledger: after } = applyImportDecisions(before, approved, [accountId]);
      const reviewed = { group: approved.batch.groups[0], rows: approved.rows, accountId };

      if (this.matched() === plan) {
        this.preview.set({ plan: reviewed, after });
        this.reviewed.emit(reviewed);
      }
    } catch (error) {
      if (error instanceof DuplicateImportReferenceError) {
        const { rows } = this.draft();
        const first = rows[error.first.row - 1];
        const second = rows[error.second.row - 1];
        const firstRow = first.original.source.row ?? error.first.row;
        const secondRow = second.original.source.row ?? error.second.row;

        this.repeatedReference.set(
          $localize`:@@importRepeatedReferenceError:Rows ${firstRow}:firstRow: (${first.date}:firstDate:) and ${secondRow}:secondRow: (${second.date}:secondDate:) share the same reference. Choose Skip row for one of them, then review again.`,
        );
      } else {
        this.invalid.set(true);
      }
    } finally {
      this.reviewing.set(false);
    }
  }

  protected basis(months: string): string[] {
    return months.trim() ? months.split(',').map((month) => month.trim()) : [];
  }

  protected edit(): void {
    this.preview.set(null);
    this.reviewed.emit(null);
  }

  protected reclassify(): void {
    this.edits.update((edits) => edits + 1);
  }

  private decision(row: DraftRow, entry: ImportReconciliationRow): ImportReconciliationDecision | undefined {
    const value = this.choice(row, entry);

    if (!value) {
      return undefined;
    }

    return value === 'post' || value === 'skip' ? { action: value } : { action: 'link', targetId: value };
  }

  private groupValue(): ImportGroup {
    const id = this.account();
    const draft = this.draft();
    let destination: ImportGroup['account'] = id ? { id } : null;

    if (id === 'new') {
      destination =
        accountInput.safeParse({
          name: draft.name,
          currency: draft.code,
          openingMinor: this.minor(draft.opening, draft.code),
        }).data ?? null;
    }

    return { account: destination, rows: draft.rows.map((row) => this.rowValue(row)), budgets: [] };
  }

  private minor(amount: string, code: Currency | ''): string | null {
    try {
      return code ? parseMoney(amount, code) : null;
    } catch {
      return null;
    }
  }

  private rowValue(item: DraftRow): ImportRow {
    return {
      ...item.original,
      currency: item.code || null,
      date: item.date || null,
      kind: item.kind,
      category: item.category.trim() || null,
      note: item.note,
      amountMinor: positiveMinor.safeParse(this.minor(item.amount, item.code)).data ?? null,
      needsReview: item.original.needsReview && !item.confirmed,
    };
  }
}
