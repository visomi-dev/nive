import {
  canPostImportMovement,
  canonicalFinanceInput,
  fileImportIdentity,
  formatMoney,
  hasImportEffects,
  importAccountReviewLabel,
  importGroup,
  importDebtPaymentContextSchema,
  importInput,
  importReconciliationPlanDigest,
  importReconciliationPlanSchema,
  importReconciliationTarget,
  importRow,
  maxPersonalImportRows,
  maxPersonalImportTargets,
  expenseItemReview,
  reviewLine,
  sha256,
  type Currency,
  type FinalizedImportReconciliationPlan,
  type ImportReconciliationDecision,
  type ImportReconciliationRow,
  type ImportReconciliationTarget,
  type ImportRow,
} from '@nive/finance';
import { z } from 'zod';

import { debtPaymentReviewLines } from './import-debt-payment-review';
import { importReviewCopy } from './import-review-copy';

export const importBatchInput = importInput.safeExtend({
  groups: z
    .array(
      importGroup.extend({
        rows: z
          .array(importRow.extend({ file: fileImportIdentity.omit({ kind: true }).optional() }))
          .min(1)
          .max(maxPersonalImportRows),
      }),
    )
    .min(1)
    .max(8),
});
export type RuntimeImportBatch = z.infer<typeof importBatchInput>;

export const runtimeImportPlanSchema = importReconciliationPlanSchema.extend({
  baseRevision: z.number().int().nonnegative(),
  debtPaymentContext: importDebtPaymentContextSchema.optional(),
  accounts: z
    .array(z.strictObject({ id: z.uuid(), name: importAccountReviewLabel }).nullable())
    .min(1)
    .max(8),
  targets: z.array(importReconciliationTarget).max(maxPersonalImportTargets),
});
export type RuntimeImportPlan = z.infer<typeof runtimeImportPlanSchema>;

export const importSelectionsSchema = z.record(
  z.string().refine((value) => {
    const row = /^group_[1-8]_row_([1-9][0-9]{0,3})$/.exec(value);

    return Boolean(row && Number(row[1]) <= maxPersonalImportRows);
  }),
  z.string().max(9),
);
export type ImportSelections = z.infer<typeof importSelectionsSchema>;

export const serializeRuntimeImportPlan = (plan: RuntimeImportPlan) =>
  canonicalFinanceInput(runtimeImportPlanSchema.parse(plan));

export async function runtimeImportPlanDigest(plan: RuntimeImportPlan): Promise<string> {
  const { baseRevision, accounts, targets, debtPaymentContext, ...reconciliation } = plan;
  const reconciliationDigest = await importReconciliationPlanDigest(reconciliation);

  return sha256(
    canonicalFinanceInput({
      baseRevision,
      accounts,
      targets,
      reconciliationDigest,
      ...(debtPaymentContext && { debtPaymentContext }),
    }),
  );
}

export function importApprovalDigest(draftDigest: string, selections: ImportSelections = {}): Promise<string> {
  return Object.keys(selections).length
    ? sha256(canonicalFinanceInput({ draftDigest, selections }))
    : Promise.resolve(draftDigest);
}

function isResolved(row: ImportReconciliationRow): row is FinalizedImportReconciliationPlan['rows'][number] {
  return Boolean(row.decision ?? (row.recordedOutcome && !row.allowedChoices.length));
}

const reasons: Record<ImportReconciliationRow['reason'], string> = {
  new: 'new row',
  recorded_bank_reference: 'bank reference already recorded',
  voided_bank_reference: 'bank reference found only on voided movements',
  cfdi_items_available: 'add items to the saved expense',
  recorded_cfdi_reference: 'invoice reference already recorded',
  voided_cfdi_reference: 'invoice reference found only on voided movements',
  repeated_reference: 'reference repeated in this batch',
  possible_match: 'possible match',
  too_many_matches: 'too many possible matches. Skip this row and review the earlier transactions',
  historical_match: 'matches an earlier movement revision',
  competing_match: 'another row may claim the same movement',
  cfdi_owner_rfc_required: 'check that your RFC matches the sender or recipient, then import the file again',
  cfdi_pending: 'invoice awaiting payment',
  cfdi_invoice_posted: 'an invoice is already recorded as a transaction',
  cfdi_payment: 'this payment updates your invoices',
  cfdi_payment_exact: 'one transaction matches this payment',
  cfdi_payment_proposals: 'choose a transaction to link, or save the payment on its own',
  cfdi_payment_unmatched: 'import the matching pending invoices first and check their currency, balance, and direction',
  cfdi_payment_currency_mismatch:
    'skip this payment. The payment, invoices, and account must use the same supported currency',
  cfdi_payment_total_mismatch: 'the amounts applied to the invoices don’t add up to the payment total',
  cfdi_evidence: 'invoice evidence requires a matching payment or confirmed settlement',
  legacy_transfer_match:
    'possible payment recorded as income or expense. Check the earlier movement before adding a transfer',
  transfer_account_invalid: 'choose two distinct active accounts with the same currency',
  account_unavailable: 'destination account unavailable',
  currency_mismatch: 'currency differs from the destination account',
  incomplete: 'correct missing or uncertain values before posting or linking',
  replay: 'source row already imported',
};

const actions = { post: 'Post', skip: 'Skip', settle: 'Save payment without a link' };

type ImportChoice = { value: string; label: string; decision: ImportReconciliationDecision };

function targetLabel(targets: Map<string, ImportReconciliationTarget>, id: string, currency?: Currency | null) {
  const target = targets.get(id);

  if (!target) {
    throw new Error('import_plan_invalid');
  }

  const { date, amountMinor, note, bankReferences, cfdiReferences, transfer } = target;

  return [
    date,
    currency && amountMinor && `${currency} ${formatMoney(amountMinor, currency)}`,
    note && reviewLine(note),
    transfer && `${reviewLine(transfer.from)} → ${reviewLine(transfer.to)}`,
    ...(bankReferences ?? []).map((reference) => `Bank reference ${reviewLine(reference)}`),
    ...(cfdiReferences ?? []).map((reference) => `CFDI UUID ${reviewLine(reference)}`),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function importReview(plan: RuntimeImportPlan, clippedInvoiceRows?: ReadonlySet<number>) {
  const targets = new Map(plan.targets.map((target) => [target.id, target]));
  const selections = plan.rows.flatMap((entry) => {
    if (isResolved(entry)) {
      return [];
    }

    const { position, allowedChoices, candidateIds } = entry;
    const { group, row } = position;
    const input = plan.batch.groups[group - 1].rows[row - 1];
    const currency = entry.paymentKind ? input.currency : undefined;
    // A CFDI with no known subtype cannot be reviewed as a cash movement.
    const untypedCfdi = input.source.format === 'cfdi' && !input.cfdi;
    const choices = allowedChoices.flatMap((action): ImportChoice[] => {
      if (untypedCfdi && action !== 'skip') {
        return [];
      }

      if (action === 'link') {
        return candidateIds.map((targetId, index) => ({
          value: `link_${index + 1}`,
          label: `Link ${index + 1} · ${targetLabel(targets, targetId, currency)}`,
          decision: { action, targetId },
        }));
      }

      if (action === 'post' && input.cfdi?.type !== 'pending' && !canPostImportMovement(input)) {
        return [];
      }

      return [{ value: action, label: actionLabel(plan, position, action), decision: { action } }];
    });

    return [{ position, key: `group_${group}_row_${row}`, label: rowLabel(plan, entry, clippedInvoiceRows), choices }];
  });

  const posted = plan.rows.filter((row) => row.decision?.action === 'post').length;
  const skipped = plan.rows.filter((row) => row.decision?.action === 'skip').length;
  const linked = plan.rows.filter((row) => row.decision?.action === 'link').length;
  const settled = plan.rows.filter((row) => row.decision?.action === 'settle').length;
  const replayed = plan.rows.filter((row) => row.recordedOutcome).length;
  const compact = plan.rows.length > 50;
  let created = 0;
  let budgets = 0;

  const listing = plan.batch.groups.flatMap(({ account, budgets: lines }, index) => {
    const group = index + 1;
    const name = reviewLine(reviewAccountName(plan, index));
    const effects = !plan.batchEffectsRecorded && hasImportEffects(plan, group);
    const create = account && 'name' in account && effects;
    const accountLine = create
      ? `Create account ${name} · ${account.currency} · opening minor units ${account.openingMinor}`
      : `Statement account ${name}`;

    created += Number(Boolean(create));
    budgets += effects ? lines.length : 0;

    return [
      `Group ${group} · ${accountLine}`,
      ...plan.rows
        .filter((row) => row.position.group === group)
        .map((row) => {
          const selected = row.decision;
          const input = plan.batch.groups[group - 1].rows[row.position.row - 1];
          const currency = row.paymentKind ? input.currency : undefined;
          let action = 'Choose an action';

          if (selected) {
            if (selected.action !== 'skip' && input.source.format === 'cfdi' && !input.cfdi) {
              throw new Error('import_decision_invalid');
            }

            action =
              selected.action === 'link'
                ? `Link · ${targetLabel(targets, selected.targetId, currency)}`
                : actionLabel(plan, row.position, selected.action);
          } else if (row.recordedOutcome) {
            action = `Replay · recorded ${row.recordedOutcome.outcome}`;
          }

          return `${action} · ${rowLabel(plan, row, clippedInvoiceRows)}`;
        }),
      ...(effects ? lines.map((line) => `Set budget · ${reviewLine(line)}`) : []),
    ];
  });
  const summary = `Post ${posted} · Link ${linked}${settled ? ` · Save ${settled} payments` : ''} · Skip ${skipped} · Replay ${replayed} · Review ${selections.length} · Create ${created} accounts · Set ${budgets} budgets`;

  const debtPayments = debtPaymentReviewLines(plan);

  return {
    listing: [...debtPayments, ...listing],
    selections,
    summary,
    compact,
    totals: compact ? [...debtPayments, ...importPeriodTotals(plan)] : [],
  };
}

function importPeriodTotals(plan: RuntimeImportPlan) {
  const copy = importReviewCopy();

  return plan.batch.groups.flatMap(({ rows, account, budgets }, index) => {
    const group = index + 1;
    const selected = plan.rows.filter(({ position }) => position.group === group);
    const dates = rows.flatMap(({ date }) => date ?? []).sort();
    const start = dates.at(0);
    const end = dates.at(-1);
    const dateRange = start && end && end !== start ? copy.fromTo(start, end) : (start ?? copy.unknownDates);
    const totals = proposedTotals(rows, selected, dates, dateRange);
    const already = selected.filter(
      ({ reason, decision }) =>
        reason === 'replay' || (reason === 'recorded_bank_reference' && decision?.action === 'skip'),
    ).length;
    const needsDecision = selected.filter((row) => !isResolved(row)).length;
    const newRows = selected.filter(({ decision }) => decision?.action === 'post').length;
    const accountName = reviewLine(reviewAccountName(plan, index));
    const effects = !plan.batchEffectsRecorded && hasImportEffects(plan, group);
    const accountLine =
      account && 'name' in account && effects
        ? `Create account ${accountName} · ${account.currency} · opening minor units ${account.openingMinor}`
        : accountName;

    return [
      `${accountLine} · ${dateRange}`,
      copy.counts(newRows, already, needsDecision),
      ...[...totals]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(
          ([label, { currency, income, expense, transfer }]) =>
            `${label} · ${copy.income} ${formatMoney(String(income), currency)} · ${copy.expense} ${formatMoney(String(expense), currency)}${transfer ? ` · ${copy.netTransfers} ${formatMoney(String(transfer), currency)}` : ''}`,
        ),
      ...(effects ? budgets.map((line) => `Set budget · ${reviewLine(line)}`) : []),
    ];
  });
}

function proposedTotals(
  rows: readonly ImportRow[],
  selected: readonly ImportReconciliationRow[],
  dates: string[],
  dateRange: string,
) {
  const months = new Set(dates.map((date) => date.slice(0, 7)));
  const years = new Set(dates.map((date) => date.slice(0, 4)));
  const totals = new Map<string, { currency: Currency; income: bigint; expense: bigint; transfer: bigint }>();

  for (const entry of selected) {
    const { date, currency, amountMinor, kind, cfdi, transfer } = rows[entry.position.row - 1];

    if (entry.decision?.action !== 'post' || !date || !currency || !amountMinor || !kind || cfdi?.type === 'pending') {
      continue;
    }

    const datePrefix = months.size <= 12 ? 7 : 4;
    const period = years.size <= 12 ? date.slice(0, datePrefix) : dateRange;
    const key = `${period} · ${currency}`;
    const total = totals.get(key) ?? { currency, income: 0n, expense: 0n, transfer: 0n };

    total[kind] += BigInt(amountMinor) * (transfer?.side === 'debit' ? -1n : 1n);
    totals.set(key, total);
  }

  return totals;
}

function actionLabel(
  plan: RuntimeImportPlan,
  { group, row }: ImportReconciliationRow['position'],
  action: 'post' | 'settle' | 'skip',
) {
  const input = plan.batch.groups[group - 1].rows[row - 1];

  if (action === 'post' && input.source.format === 'cfdi') {
    if (input.cfdi?.type === 'pending') {
      return 'Save pending invoice';
    }

    if (!canPostImportMovement(input)) {
      throw new Error('import_decision_invalid');
    }

    return 'Post and confirm settlement';
  }

  return actions[action];
}

function rowLabel(
  plan: RuntimeImportPlan,
  { position, sourceIdentity, reason, transfer, paymentKind, settlementAmountMinor }: ImportReconciliationRow,
  clippedInvoiceRows?: ReadonlySet<number>,
) {
  const { group, row } = position;
  const input = plan.batch.groups[group - 1].rows[row - 1];
  const { source, currency, amountMinor, date, kind, category, cfdi } = input;
  const locator = sourceIdentity.kind === 'file' ? sourceIdentity.position : source;
  const sourcePosition = formatImportLocator(source, locator);
  const total = currency && amountMinor ? `${currency} ${formatMoney(amountMinor, currency)}` : 'Unknown amount';
  const amount =
    currency && settlementAmountMinor
      ? `Settle ${currency} ${formatMoney(settlementAmountMinor, currency)} of ${total}`
      : total;

  return [
    `Group ${group}, row ${row}`,
    sourcePosition,
    reviewLine(reviewAccountName(plan, group - 1)),
    date ?? 'Unknown date',
    paymentKind ?? kind ?? 'Unknown direction',
    ...paymentReview(cfdi),
    transfer && `${reviewLine(transfer.from)} → ${reviewLine(transfer.to)}`,
    amount,
    source.reference ? `Reference ${reviewLine(source.reference)}` : 'No reference',
    reasons[reason],
    importNote(input, clippedInvoiceRows?.has(row)),
    ...(input.amountMinor ? expenseItemReview({ amountMinor: input.amountMinor, items: input.items }) : []),
    input.itemizationIssue && itemizationIssues[input.itemizationIssue],
    category && reviewLine(category),
  ]
    .filter(Boolean)
    .join(' · ');
}

function paymentReview(cfdi: ImportRow['cfdi']) {
  if (cfdi?.type !== 'payment') {
    return [];
  }

  return [
    cfdi.counterparty?.name && reviewLine(cfdi.counterparty.name),
    cfdi.counterparty?.rfc,
    cfdi.operationReference && reviewLine(cfdi.operationReference),
    ...cfdi.allocations.map(({ invoice, currency, amountMinor }) => {
      const id = invoice ?? 'unknown';

      if (currency && amountMinor !== null) {
        return `Invoice ${id} (${currency} ${formatMoney(amountMinor, currency)})`;
      }

      const amount = amountMinor === null ? 'unknown amount' : `${amountMinor} minor units`;

      return `Invoice ${id} (${currency ?? 'unknown currency'}, ${amount})`;
    }),
  ];
}

const itemizationIssues = {
  too_many_items: 'Over 200 items. Review the total before saving.',
  invalid_items: 'The items could not be imported. Review the total before saving.',
  items_total: 'The items do not fit the total. Review the total before saving.',
};

function importNote({ note, source, cfdi }: ImportRow, clipped?: boolean) {
  if (clipped) {
    return `${reviewLine(note)} · Description clipped at 140 characters`;
  }

  // Structured and saved plans do not carry the clipping flag from the XML parser.
  if (clipped === undefined && source.format === 'cfdi' && cfdi?.type !== 'payment' && note) {
    return `${reviewLine(note)} · Description may be clipped at 140 characters`;
  }

  return note && reviewLine(note);
}

function reviewAccountName(plan: RuntimeImportPlan, index: number) {
  const { account } = plan.batch.groups[index];
  const proposedName = account && 'name' in account ? account.name : null;

  return plan.accounts[index]?.name ?? proposedName ?? 'Unavailable account';
}

function formatImportLocator(
  source: RuntimeImportBatch['groups'][number]['rows'][number]['source'],
  locator: Pick<RuntimeImportBatch['groups'][number]['rows'][number]['source'], 'sheet' | 'page' | 'row'>,
) {
  return [
    source.format.toUpperCase(),
    source.document && `document ${source.document}`,
    locator.sheet && `sheet ${reviewLine(locator.sheet)}`,
    locator.page && `page ${locator.page}`,
    locator.row && `row ${locator.row}`,
  ]
    .filter(Boolean)
    .join(' ');
}

export function selectImportDecisions(
  plan: RuntimeImportPlan,
  content: Record<string, unknown> = {},
): RuntimeImportPlan {
  const { selections } = importReview(plan);
  const decisions = new Map(
    selections.map(({ key, choices }) => {
      const value = content[key];
      const choice = choices.find((option) => option.value === value);

      if (!choice) {
        throw new Error(value === undefined ? 'import_decision_required' : 'import_decision_invalid');
      }

      return [key, choice.decision];
    }),
  );

  if (Object.keys(content).length !== decisions.size) {
    throw new Error('import_decision_invalid');
  }

  return {
    ...plan,
    rows: plan.rows.map((entry) => {
      const selected = decisions.get(`group_${entry.position.group}_row_${entry.position.row}`);

      return selected ? { ...entry, decision: selected } : entry;
    }),
  };
}
