import { z } from 'zod';

import { limitImportCandidates, maxPersonalImportCandidates, maxPersonalImportRows } from './import-limits';
import { canonicalFinanceInput, sha256 } from './digest';
import {
  cfdiSettlementReasons,
  classifyCfdiSettlement,
  competingCfdiPayment,
  includePlannedCfdiPayment,
  pendingInvoiceRecorded,
  plannedInvoiceCandidates,
  validateCfdiSelections,
  type PaymentLink,
} from './import-cfdi-settlement';
import {
  checkImportAccountCreation,
  movementsWithReference,
  occurrenceKey,
  readRecordedOutcomes,
  referenceKey,
} from './import-evidence';
import { importAccountLabel, importTransferReview } from './import-reconciliation-targets';
import {
  classifyTransferRow,
  includePlannedTransfers,
  oppositeTransfer,
  recordedTransferClaims,
  sameTransferReference,
  transferClaim,
  transferReview,
  transferRowIssue,
  verifiedTransferReference,
  type StatementTransferContext,
} from './import-transfer-reconciliation';
import { importDigest, importInput, isCfdiPaymentGroup, type ImportBatch, type ImportRow } from './imports';
import {
  accountInput,
  fileImportIdentity,
  importPlanPosition,
  importRowOutcome,
  importSourceIdentity,
  positiveMinor,
  type ImportRowOutcome,
  type Ledger,
  type MovementInput,
} from './ledger';

const importDecision = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['post', 'settle', 'skip']) }),
  z.strictObject({ action: z.literal('link'), targetId: z.uuid() }),
]);

export type ImportReconciliationDecision = z.infer<typeof importDecision>;

const rowOptionsSchema = z.strictObject({
  position: importPlanPosition,
  file: fileImportIdentity.optional(),
  // Evidence may link to a proposed ID if that bank row is approved for posting.
  movementId: z.uuid().optional(),
});

export type ImportReconciliationRowOptions = z.infer<typeof rowOptionsSchema>;

const planRow = z.strictObject({
  position: importPlanPosition,
  sourceIdentity: importSourceIdentity,
  reason: z.enum([
    'new',
    'recorded_bank_reference',
    'voided_bank_reference',
    'recorded_cfdi_reference',
    'voided_cfdi_reference',
    'repeated_reference',
    'possible_match',
    'too_many_matches',
    'historical_match',
    'competing_match',
    'cfdi_evidence',
    'cfdi_owner_rfc_required',
    ...cfdiSettlementReasons,
    'legacy_transfer_match',
    'transfer_account_invalid',
    'account_unavailable',
    'currency_mismatch',
    'incomplete',
    'replay',
  ]),
  allowedChoices: z.array(z.enum(['post', 'settle', 'skip', 'link'])).max(3),
  candidateIds: z.array(z.uuid()).max(maxPersonalImportCandidates),
  competingPositions: z.array(importPlanPosition).max(1),
  decision: importDecision.optional(),
  transferReferenceTargetId: z.uuid().optional(),
  recordedOutcome: importRowOutcome.optional(),
  transfer: importTransferReview.optional(),
  paymentKind: z.enum(['income', 'expense']).optional(),
  settlementAmountMinor: positiveMinor.optional(),
});

export type ImportReconciliationRow = z.infer<typeof planRow>;

export const importReconciliationPlanSchema = z.strictObject({
  version: z.literal(1),
  batch: importInput,
  batchEffectsRecorded: z.literal(true).optional(),
  rowOptions: z.array(rowOptionsSchema).max(maxPersonalImportRows),
  rows: z.array(planRow).min(1).max(maxPersonalImportRows),
});
export type ImportReconciliationPlan = z.infer<typeof importReconciliationPlanSchema>;

export type FinalizedImportReconciliationPlan = Omit<ImportReconciliationPlan, 'rows'> & {
  rows: (ImportReconciliationRow &
    ({ decision: ImportReconciliationDecision } | { recordedOutcome: ImportRowOutcome }))[];
};

type RowContext = StatementTransferContext &
  Pick<ImportReconciliationRow, 'position' | 'sourceIdentity'> & {
    movementId: string | undefined;
  };

type Classification = Pick<ImportReconciliationRow, 'reason' | 'allowedChoices' | 'decision' | 'recordedOutcome'> & {
  candidateIds?: string[];
};

const positionKey = ({ group, row }: z.infer<typeof importPlanPosition>) => `${group}:${row}`;

export class DuplicateImportReferenceError extends Error {
  constructor(
    readonly first: ImportReconciliationRow['position'],
    readonly second: ImportReconciliationRow['position'],
  ) {
    super('duplicate_reference');
  }
}

function claimKey(id: string, row: ImportRow): string {
  if (row.cfdi?.type === 'payment') {
    return `payment:${id}`;
  }

  return row.kind === 'transfer' ? transferClaim(id, row.transfer?.side) : id;
}

function matchingValues(row: ImportRow, movement: MovementInput, account: RowContext['account']) {
  return movement.accountId === account && movement.kind === row.kind && movement.amountMinor === row.amountMinor;
}

function rowIssue(
  ledger: Ledger,
  { row, account, currency }: RowContext,
): ImportReconciliationRow['reason'] | undefined {
  if (!currency) {
    return 'account_unavailable';
  }

  if (row.needsReview || !row.kind || !row.date || !row.currency || !row.amountMinor) {
    return 'incomplete';
  }

  if (row.currency !== currency) {
    return 'currency_mismatch';
  }

  if (row.kind !== 'transfer') {
    return row.transfer ? 'incomplete' : undefined;
  }

  return transferRowIssue(ledger, row, account, currency);
}

function classifyReference(active: boolean, invoice: boolean, incomplete: boolean, autoSkip: boolean): Classification {
  if (!active) {
    return {
      reason: invoice ? 'voided_cfdi_reference' : 'voided_bank_reference',
      allowedChoices: incomplete ? ['skip'] : ['post', 'skip'],
    };
  }

  return {
    reason: invoice ? 'recorded_cfdi_reference' : 'recorded_bank_reference',
    allowedChoices: invoice || incomplete || autoSkip ? ['skip'] : ['post', 'skip'],
    decision: autoSkip ? { action: 'skip' } : undefined,
  };
}

function classifyRow(
  ledger: Ledger,
  context: RowContext,
  recorded: Ledger['movements'],
  claimedIds: ReadonlySet<string>,
  autoSkip: boolean,
): Classification {
  const { row, account, recordedOutcome } = context;

  if (recordedOutcome) {
    return { reason: 'replay', allowedChoices: [], recordedOutcome };
  }

  const invoice = row.source.format === 'cfdi';
  const reference = row.source.reference;

  const issue = rowIssue(ledger, context);

  if (row.kind === 'transfer') {
    if (autoSkip) {
      return classifyReference(true, false, false, true);
    }

    return issue
      ? { reason: issue, allowedChoices: ['skip'] }
      : classifyTransferRow(ledger, context, recorded, claimedIds);
  }

  if (invoice && pendingInvoiceRecorded(ledger, row)) {
    return { reason: 'recorded_cfdi_reference', allowedChoices: ['skip'] };
  }

  if (recorded.length) {
    return classifyReference(
      recorded.some(({ voided }) => !voided),
      invoice,
      Boolean(issue),
      autoSkip,
    );
  }

  if (issue) {
    return { reason: issue, allowedChoices: ['skip'] };
  }

  const matches = ledger.movements.filter(
    ({ voided, movement, sources }) =>
      !voided &&
      matchingValues(row, movement, account) &&
      (invoice || movement.date === row.date) &&
      (invoice || !reference || !sources?.some((source) => source.format !== 'cfdi' && source.reference)),
  );
  const candidateIds = matches.flatMap(({ id, category }) =>
    !claimedIds.has(id) && (!category || !row.category || category === row.category) ? [id] : [],
  );

  if (invoice || matches.length) {
    return {
      reason: invoice ? 'cfdi_evidence' : 'possible_match',
      allowedChoices: candidateIds.length ? ['post', 'skip', 'link'] : ['post', 'skip'],
      candidateIds,
    };
  }

  if (
    !reference &&
    ledger.movements.some(
      ({ voided, revisions }) =>
        !voided &&
        revisions?.some(({ movement }) => matchingValues(row, movement, account) && movement.date === row.date),
    )
  ) {
    return { reason: 'historical_match', allowedChoices: ['post', 'skip'] };
  }

  return { reason: 'new', allowedChoices: ['post', 'skip'], decision: { action: 'post' } };
}

export async function classifyImportReconciliation(
  ledger: Ledger,
  input: ImportBatch,
  options: readonly ImportReconciliationRowOptions[] = [],
): Promise<ImportReconciliationPlan> {
  const batch = importInput.parse(input);
  const configuredRows = z.array(rowOptionsSchema).max(maxPersonalImportRows).parse(options);
  const optionsByPosition = new Map(configuredRows.map((item) => [positionKey(item.position), item]));

  if (optionsByPosition.size !== configuredRows.length) {
    throw new Error('import_plan_invalid');
  }

  const digest = await importDigest(batch);
  const recorded = readRecordedOutcomes(ledger, batch, digest, configuredRows);
  const { outcomes, batchEffectsRecorded, legacyReplay, batchFileFallbacks } = recorded;
  const seenOccurrences = new Set<string>();
  const reservedIds = new Set(ledger.movements.map(({ id }) => id));

  await checkImportAccountCreation(ledger, batch, digest, optionsByPosition);

  const contexts = batch.groups.flatMap(({ account, budgets, rows }, index) => {
    const group = index + 1;
    const accountId = account && 'id' in account ? account.id : undefined;
    const existing = ledger.accounts.find(({ id }) => id === accountId);
    const newAccount = accountInput.safeParse(account);
    const available = !existing?.archived || isCfdiPaymentGroup({ rows, budgets });
    const currency = available ? (existing?.currency ?? newAccount.data?.currency) : undefined;
    const accountName = existing ? importAccountLabel(ledger.accounts, existing) : newAccount.data?.name;
    const statementAccount = accountId ?? group;

    return rows.map((row, rowIndex): RowContext => {
      const position = { group, row: rowIndex + 1 };
      const key = positionKey(position);
      const option = optionsByPosition.get(key);
      const batchIdentity = { kind: 'batch' as const, digest, position };
      const sourceIdentity = option?.file ?? batchIdentity;
      const identityKey = occurrenceKey(sourceIdentity);
      // Identical parsed rows from explicitly different files are distinct occurrences.
      const batchKey = occurrenceKey(batchIdentity);
      const recordedOutcome = option?.file
        ? (outcomes.get(identityKey) ?? batchFileFallbacks.get(batchKey))
        : outcomes.get(batchKey);
      const movementId = recordedOutcome || legacyReplay ? undefined : option?.movementId;

      if (seenOccurrences.has(identityKey)) {
        throw new Error('import_source_conflict');
      }

      if (movementId && reservedIds.has(movementId)) {
        throw new Error('movement_conflict');
      }

      seenOccurrences.add(identityKey);
      optionsByPosition.delete(key);

      if (movementId) {
        reservedIds.add(movementId);
      }

      return {
        position,
        sourceIdentity,
        row,
        account: statementAccount,
        currency,
        movementId,
        recordedOutcome,
        accountName,
      };
    });
  });

  if (optionsByPosition.size) {
    throw new Error('import_plan_invalid');
  }

  const referencesByRow = contexts.map(({ account, row, recordedOutcome }) => {
    const reference = row.source.reference?.toLowerCase();

    if (recordedOutcome || legacyReplay || !reference) {
      return [];
    }

    return row.kind === 'transfer'
      ? ledger.movements.filter(({ sources }) => sources?.some((source) => sameTransferReference(source, account, row)))
      : movementsWithReference(ledger, account, row, reference);
  });
  const claimedIds = recordedTransferClaims(contexts);
  // Claim automatic skips before offering any links, including to rows earlier in the batch.
  const autoMatches = contexts.map((context, index) => {
    const { row, account } = context;

    if (row.source.format === 'cfdi' || rowIssue(ledger, context)) {
      return undefined;
    }

    const matches = referencesByRow[index].filter((entry) => {
      if (row.kind === 'transfer') {
        return verifiedTransferReference(entry, context);
      }

      const { movement, voided } = entry;

      return !voided && matchingValues(row, movement, account) && movement.date === row.date;
    });
    const match =
      row.kind === 'transfer' && matches.length !== 1
        ? undefined
        : matches.find(({ id }) => !claimedIds.has(claimKey(id, row)));

    if (match) {
      claimedIds.add(claimKey(match.id, row));
    }

    return match?.id;
  });
  const classified = contexts.map((context, index): ImportReconciliationRow & { paymentLink?: PaymentLink } => {
    const autoMatch = autoMatches[index];
    const match =
      legacyReplay && !context.recordedOutcome
        ? { reason: 'replay' as const, allowedChoices: ['skip' as const], decision: { action: 'skip' as const } }
        : (classifyCfdiSettlement(ledger, context, contexts) ??
          classifyRow(ledger, context, referencesByRow[index], claimedIds, Boolean(autoMatch)));

    const transfer = transferReview(ledger, context);

    const entry = {
      position: context.position,
      sourceIdentity: context.sourceIdentity,
      competingPositions: [],
      candidateIds: [],
      ...match,
      allowedChoices: [...match.allowedChoices],
      ...(transfer && { transfer }),
      ...(autoMatch && context.row.kind === 'transfer' && { transferReferenceTargetId: autoMatch }),
    };

    return limitImportCandidates(entry);
  });
  const proposals = classified.map(({ paymentLink, ...entry }, index): ImportReconciliationRow => {
    const context = contexts[index];

    if (entry.reason === 'too_many_matches') {
      return entry;
    }

    if (context.row.kind === 'transfer') {
      return includePlannedTransfers(entry, context, contexts, classified);
    }

    if (paymentLink) {
      return includePlannedCfdiPayment(entry, paymentLink, context, contexts, classified);
    }

    if (entry.reason !== 'cfdi_evidence') {
      return entry;
    }

    const planned = plannedInvoiceCandidates(context, contexts, classified);

    return planned.length
      ? { ...entry, allowedChoices: ['post', 'skip', 'link'], candidateIds: [...entry.candidateIds, ...planned] }
      : entry;
  });
  const rows = proposals.map(limitImportCandidates);
  const references = contexts.map((context, index) =>
    rows[index].allowedChoices.some((action) => action === 'post' || action === 'settle')
      ? referenceKey(context)
      : undefined,
  );

  return {
    version: 1,
    batch,
    ...(batchEffectsRecorded && { batchEffectsRecorded: true }),
    rowOptions: configuredRows,
    rows: rows.map((entry, index) => {
      const reference = references[index];
      const repeated = Boolean(reference && references.some((key, other) => other !== index && reference === key));
      const candidates = new Set(entry.candidateIds);
      const competing = rows.find(({ candidateIds }, other) => {
        if (other === index) {
          return false;
        }

        const sameReference = reference !== undefined && reference === references[other];

        const otherId = contexts[other].movementId;
        const ownId = contexts[index].movementId;
        const opposite = oppositeTransfer(contexts[index], contexts[other]);
        const offersOther = otherId !== undefined && candidates.has(otherId);
        const offersOwn = ownId !== undefined && candidateIds.includes(ownId);
        const plannedPair = opposite && (offersOther || offersOwn);
        const sharedTarget =
          Boolean(entry.paymentKind) === Boolean(rows[other].paymentKind) &&
          candidateIds.some((id) => candidates.has(id)) &&
          !opposite;

        return sameReference || sharedTarget || plannedPair;
      });

      if (!competing) {
        return entry;
      }

      let reason: ImportReconciliationRow['reason'] = 'competing_match';

      if (
        entry.reason === 'voided_bank_reference' ||
        entry.reason === 'voided_cfdi_reference' ||
        entry.reason === 'legacy_transfer_match'
      ) {
        reason = entry.reason;
      } else if (repeated) {
        reason = 'repeated_reference';
      } else if (entry.paymentKind) {
        reason = 'cfdi_payment_proposals';
      }

      const challenged = { ...entry, reason, competingPositions: [competing.position], decision: undefined };

      return competingCfdiPayment(challenged, classified[index].paymentLink?.partial);
    }),
  };
}

function validateChoice(
  entry: ImportReconciliationRow,
  reviewed: ImportReconciliationRow,
): FinalizedImportReconciliationPlan['rows'][number] {
  const selected = reviewed.decision;

  if (
    positionKey(reviewed.position) !== positionKey(entry.position) ||
    occurrenceKey(reviewed.sourceIdentity) !== occurrenceKey(entry.sourceIdentity)
  ) {
    throw new Error('import_plan_invalid');
  }

  if (!selected) {
    if (entry.recordedOutcome) {
      return { ...entry, recordedOutcome: entry.recordedOutcome };
    }

    throw new Error('import_decision_required');
  }

  if (!(entry.allowedChoices.includes(selected.action) && reviewed.allowedChoices.includes(selected.action))) {
    throw new Error('import_decision_invalid');
  }

  if (
    selected.action === 'link' &&
    !(entry.candidateIds.includes(selected.targetId) && reviewed.candidateIds.includes(selected.targetId))
  ) {
    throw new Error('match_invalid');
  }

  return { ...entry, decision: selected };
}

export async function validateImportReconciliation(
  ledger: Ledger,
  plan: unknown,
): Promise<FinalizedImportReconciliationPlan> {
  const submitted = importReconciliationPlanSchema.safeParse(plan);

  if (!submitted.success) {
    throw new Error('import_plan_invalid');
  }

  const { batch, rowOptions, rows } = submitted.data;
  const current = await classifyImportReconciliation(ledger, batch, rowOptions);

  if (rows.length !== current.rows.length) {
    throw new Error('import_plan_invalid');
  }

  const postedIds = new Set<string>();
  const claimedIds = recordedTransferClaims(current.rows);
  const linkedIds = new Set<string>();
  const recordedReferences = new Map<string, ImportReconciliationRow['position']>();
  const optionsByPosition = new Map(rowOptions.map((item) => [positionKey(item.position), item]));
  const finalized = current.rows.map((entry, index) => {
    const finalizedRow = validateChoice(entry, rows[index]);
    const selected = finalizedRow.decision;
    const { group, row } = entry.position;

    if (!selected) {
      return finalizedRow;
    }

    const source = batch.groups[group - 1];
    const account = source.account && 'id' in source.account ? source.account.id : group;
    const input = source.rows[row - 1];
    const reference = referenceKey({ row: input, account });

    if (selected.action !== 'skip' && reference) {
      const first = recordedReferences.get(reference);

      if (first) {
        throw new DuplicateImportReferenceError(first, entry.position);
      }

      recordedReferences.set(reference, entry.position);
    }

    if (selected.action === 'link') {
      const key = claimKey(selected.targetId, input);

      if (claimedIds.has(key)) {
        throw new Error('import_target_claimed');
      }

      claimedIds.add(key);
      linkedIds.add(selected.targetId);
    }

    const movementId = optionsByPosition.get(positionKey(entry.position))?.movementId;

    if (selected.action === 'post' && movementId) {
      postedIds.add(movementId);
    }

    return finalizedRow;
  });
  const existingIds = new Set(ledger.movements.map(({ id }) => id));

  if ([...linkedIds].some((id) => !existingIds.has(id) && !postedIds.has(id))) {
    throw new Error('match_invalid');
  }

  const approved = { ...current, rows: finalized };

  validateCfdiSelections(ledger, approved);

  return approved;
}

export function importReconciliationPlanDigest(plan: ImportReconciliationPlan): Promise<string> {
  return sha256(canonicalFinanceInput(importReconciliationPlanSchema.parse(plan)));
}
