import { z } from 'zod';

import { limitImportCandidates, maxPersonalImportRows } from './import-limits';
import { canonicalFinanceInput, sha256 } from './digest';
import {
  classifyCfdiSettlement,
  competingCfdiPayment,
  includePlannedCfdiPayment,
  pendingInvoiceRecorded,
  plannedInvoiceCandidates,
  type PaymentLink,
} from './import-cfdi-settlement';
import {
  bankMatches,
  checkImportAccountCreation,
  classifyUnrecordedImportRow,
  matchingValues,
  movementsWithReference,
  occurrenceKey,
  readRecordedOutcomes,
  referenceKey,
} from './import-evidence';
import { classifyRecordedInvoiceItems, importAccountLabel } from './import-reconciliation-targets';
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
import { accountInput, type importPlanPosition, type Ledger } from './ledger';
import {
  importReconciliationPlanSchema,
  rowOptionsSchema,
  type ImportReconciliationPlan,
  type ImportReconciliationRow,
  type ImportReconciliationRowOptions,
} from './import-reconciliation-plan';

export {
  importReconciliationPlanSchema,
  type FinalizedImportReconciliationPlan,
  type ImportReconciliationDecision,
  type ImportReconciliationPlan,
  type ImportReconciliationRow,
  type ImportReconciliationRowOptions,
} from './import-reconciliation-plan';

type RowContext = StatementTransferContext &
  Pick<ImportReconciliationRow, 'position' | 'sourceIdentity'> & {
    movementId: string | undefined;
  };

type Classification = Pick<ImportReconciliationRow, 'reason' | 'allowedChoices' | 'decision' | 'recordedOutcome'> & {
  candidateIds?: string[];
};

export const positionKey = ({ group, row }: z.infer<typeof importPlanPosition>) => `${group}:${row}`;

export function claimKey(id: string, row: ImportRow): string {
  if (row.cfdi?.type === 'payment') {
    return `payment:${id}`;
  }

  return row.kind === 'transfer' ? transferClaim(id, row.transfer?.side) : id;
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
  { autoSkip, unreferenced }: { autoSkip: boolean; unreferenced: ReturnType<typeof bankMatches>['withoutReference'] },
): Classification {
  const { row, recordedOutcome } = context;

  if (recordedOutcome) {
    return { reason: 'replay', allowedChoices: [], recordedOutcome };
  }

  const invoice = row.source.format === 'cfdi';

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

  return classifyUnrecordedImportRow(ledger, context, claimedIds, unreferenced);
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
  const { outcomes, batchEffectsRecorded, receiptOnlyReplay, batchFileFallbacks } = recorded;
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
      const movementId = recordedOutcome || receiptOnlyReplay ? undefined : option?.movementId;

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

  const { byReference, withoutReference } = bankMatches(ledger);
  const referencesByRow = contexts.map(({ account, row, recordedOutcome }) => {
    const reference = row.source.reference?.toLowerCase();

    if (recordedOutcome || receiptOnlyReplay || !reference) {
      return [];
    }

    if (row.kind === 'transfer') {
      return ledger.movements.filter(({ sources }) =>
        sources?.some((source) => sameTransferReference(source, account, row)),
      );
    }

    return row.source.format === 'cfdi'
      ? movementsWithReference(ledger, account, row, reference)
      : (byReference.get(JSON.stringify([account, row.kind, reference])) ?? []);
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
    const itemization = classifyRecordedInvoiceItems(ledger, context, () => !rowIssue(ledger, context));
    const match =
      itemization ??
      (receiptOnlyReplay && !context.recordedOutcome
        ? { reason: 'replay' as const, allowedChoices: ['skip' as const], decision: { action: 'skip' as const } }
        : (classifyCfdiSettlement(ledger, context, contexts) ??
          classifyRow(ledger, context, referencesByRow[index], claimedIds, {
            autoSkip: Boolean(autoMatch),
            unreferenced: withoutReference,
          })));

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

  const referenceCounts = new Map<string, number>();

  for (const reference of references) {
    if (reference) {
      referenceCounts.set(reference, (referenceCounts.get(reference) ?? 0) + 1);
    }
  }

  const offered = new Set(rows.flatMap(({ candidateIds }) => candidateIds));

  return {
    version: 1,
    batch,
    ...(batchEffectsRecorded && { batchEffectsRecorded: true }),
    rowOptions: configuredRows,
    rows: rows.map((entry, index) => {
      const reference = references[index];
      const repeated = Boolean(reference && (referenceCounts.get(reference) ?? 0) > 1);
      const ownId = contexts[index].movementId;

      if (!repeated && !entry.candidateIds.length && !(ownId && offered.has(ownId))) {
        return entry;
      }

      const candidates = new Set(entry.candidateIds);
      const competing = rows.find(({ candidateIds }, other) => {
        if (other === index) {
          return false;
        }

        const sameReference = reference !== undefined && reference === references[other];

        const otherId = contexts[other].movementId;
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

export function importReconciliationPlanDigest(plan: ImportReconciliationPlan): Promise<string> {
  return sha256(canonicalFinanceInput(importReconciliationPlanSchema.parse(plan)));
}

export { DuplicateImportReferenceError, validateImportReconciliation } from './import-reconciliation-validation';
