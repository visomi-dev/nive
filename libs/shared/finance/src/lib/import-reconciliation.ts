import { z } from 'zod';

import { canonicalFinanceInput, sha256 } from './digest';
import {
  applyImportBudgets,
  attachImportSource,
  importDigest,
  importInput,
  type ImportBatch,
  type ImportRow,
} from './imports';
import {
  accountInput,
  addAccount,
  fileImportIdentity,
  importPlanPosition,
  importRowOutcome,
  importSourceIdentity,
  ledgerMovement,
  ledgerSchema,
  movementInput,
  postMovement,
  type Currency,
  type ImportRowOutcome,
  type ImportSourceIdentity,
  type Ledger,
  type MovementInput,
} from './ledger';

const importDecision = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['post', 'skip']) }),
  z.strictObject({ action: z.literal('link'), targetId: z.uuid() }),
]);

export type ImportReconciliationDecision = z.infer<typeof importDecision>;

const rowOptionsSchema = z.strictObject({
  position: importPlanPosition,
  file: fileImportIdentity.optional(),
  // A CFDI may link to the proposed ID if that bank row is approved for posting.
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
    'historical_match',
    'competing_match',
    'cfdi_evidence',
    'account_unavailable',
    'currency_mismatch',
    'incomplete',
    'replay',
  ]),
  allowedChoices: z.array(z.enum(['post', 'skip', 'link'])).max(3),
  candidateIds: z.array(z.uuid()).max(1050),
  competingPositions: z.array(importPlanPosition).max(49),
  decision: importDecision.optional(),
  recordedOutcome: importRowOutcome.optional(),
});

export type ImportReconciliationRow = z.infer<typeof planRow>;

export const importReconciliationPlanSchema = z.strictObject({
  version: z.literal(1),
  batch: importInput,
  rowOptions: z.array(rowOptionsSchema).max(50),
  rows: z.array(planRow).min(1).max(50),
});
export type ImportReconciliationPlan = z.infer<typeof importReconciliationPlanSchema>;

export type FinalizedImportReconciliationPlan = Omit<ImportReconciliationPlan, 'rows'> & {
  rows: (ImportReconciliationRow &
    ({ decision: ImportReconciliationDecision } | { recordedOutcome: ImportRowOutcome }))[];
};

type RowContext = Pick<ImportReconciliationRow, 'position' | 'sourceIdentity'> & {
  account: string | number;
  currency: Currency | undefined;
  row: ImportRow;
  movementId: string | undefined;
  recordedOutcome: ImportRowOutcome | undefined;
};

type Classification = Pick<ImportReconciliationRow, 'reason' | 'allowedChoices' | 'decision' | 'recordedOutcome'> & {
  candidateIds?: string[];
};

const positionKey = ({ group, row }: z.infer<typeof importPlanPosition>) => `${group}:${row}`;

function occurrenceKey({ kind, digest, position }: ImportSourceIdentity): string {
  return canonicalFinanceInput({ kind, digest: digest.toLowerCase(), position });
}

function referenceKey({ account, row }: Pick<RowContext, 'account' | 'row'>): string | undefined {
  const reference = row.source.reference?.toLowerCase();

  return reference && row.kind
    ? JSON.stringify([account, row.kind, row.source.format === 'cfdi', reference])
    : undefined;
}

function readRecordedOutcomes(ledger: Ledger) {
  const outcomes = new Map<string, ImportRowOutcome>();

  for (const receipt of ledger.imports) {
    for (const outcome of receipt.rowOutcomes ?? []) {
      const key = occurrenceKey(outcome.sourceIdentity);

      if (!outcomes.has(key)) {
        outcomes.set(key, outcome);
      }
    }
  }

  return outcomes;
}

function matchingValues(row: ImportRow, movement: MovementInput, account: RowContext['account']) {
  return movement.accountId === account && movement.kind === row.kind && movement.amountMinor === row.amountMinor;
}

function movementsWithReference(ledger: Ledger, account: RowContext['account'], row: ImportRow) {
  const reference = row.source.reference?.toLowerCase();
  const invoice = row.source.format === 'cfdi';

  if (!reference) {
    return [];
  }

  return ledger.movements.filter(
    ({ movement, sources }) =>
      movement.accountId === account &&
      movement.kind === row.kind &&
      sources?.some(
        (source) => (source.format === 'cfdi') === invoice && source.reference?.toLowerCase() === reference,
      ),
  );
}

function rowIssue(row: ImportRow, currency: Currency | undefined): ImportReconciliationRow['reason'] | undefined {
  if (!currency) {
    return 'account_unavailable';
  }

  if (row.needsReview || !row.kind || !row.date || !row.currency || !row.amountMinor) {
    return 'incomplete';
  }

  return row.currency === currency ? undefined : 'currency_mismatch';
}

function classifyRow(
  ledger: Ledger,
  { row, account, currency, recordedOutcome }: RowContext,
  recorded: Ledger['movements'],
  claimedIds: ReadonlySet<string>,
): Classification {
  if (recordedOutcome) {
    return { reason: 'replay', allowedChoices: [], recordedOutcome };
  }

  const invoice = row.source.format === 'cfdi';
  const reference = row.source.reference;

  if (recorded.some(({ voided }) => !voided)) {
    return invoice
      ? { reason: 'recorded_cfdi_reference', allowedChoices: ['skip'] }
      : { reason: 'recorded_bank_reference', allowedChoices: ['skip'], decision: { action: 'skip' } };
  }

  const issue = rowIssue(row, currency);

  if (recorded.length) {
    return {
      reason: invoice ? 'voided_cfdi_reference' : 'voided_bank_reference',
      allowedChoices: issue ? ['skip'] : ['post', 'skip'],
    };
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

function plannedCandidates(invoice: RowContext, contexts: RowContext[], rows: ImportReconciliationRow[]): string[] {
  return contexts.flatMap(({ account, row, movementId }, index) =>
    movementId &&
    row.source.format !== 'cfdi' &&
    rows[index].allowedChoices.includes('post') &&
    account === invoice.account &&
    row.currency === invoice.row.currency &&
    row.kind === invoice.row.kind &&
    row.amountMinor === invoice.row.amountMinor &&
    (!row.category || !invoice.row.category || row.category === invoice.row.category)
      ? [movementId]
      : [],
  );
}

export async function classifyImportReconciliation(
  ledger: Ledger,
  input: ImportBatch,
  options: readonly ImportReconciliationRowOptions[] = [],
): Promise<ImportReconciliationPlan> {
  const batch = importInput.parse(input);
  const configuredRows = z.array(rowOptionsSchema).max(50).parse(options);
  const optionsByPosition = new Map(configuredRows.map((item) => [positionKey(item.position), item]));

  if (optionsByPosition.size !== configuredRows.length) {
    throw new Error('import_plan_invalid');
  }

  const digest = await importDigest(batch);
  const outcomes = readRecordedOutcomes(ledger);
  const batchOutcomes = ledger.imports.find((receipt) => receipt.digest === digest && receipt.rowOutcomes)?.rowOutcomes;
  const seenOccurrences = new Set<string>();
  const reservedIds = new Set(ledger.movements.map(({ id }) => id));
  let batchIndex = 0;

  const contexts = batch.groups.flatMap(({ account, rows }, index) => {
    const group = index + 1;
    const accountId = account && 'id' in account ? account.id : undefined;
    const existing = ledger.accounts.find(({ id }) => id === accountId);
    const newAccount = accountInput.safeParse(account);
    const currency = existing?.archived ? undefined : (existing?.currency ?? newAccount.data?.currency);

    return rows.map((row, rowIndex): RowContext => {
      const position = { group, row: rowIndex + 1 };
      const key = positionKey(position);
      const option = optionsByPosition.get(key);
      const batchIdentity = { kind: 'batch' as const, digest, position };
      const sourceIdentity = option?.file ?? batchIdentity;
      const identityKey = occurrenceKey(sourceIdentity);
      // Receipts store one outcome per row in batch order, even for file identities.
      // Identical parsed rows from explicitly different files are distinct occurrences.
      const savedOutcome = option?.file ? outcomes.get(identityKey) : batchOutcomes?.[batchIndex];
      const recordedOutcome = savedOutcome ?? outcomes.get(occurrenceKey(batchIdentity));
      const movementId = recordedOutcome ? undefined : option?.movementId;

      batchIndex++;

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

      return { position, sourceIdentity, row, account: accountId ?? group, currency, movementId, recordedOutcome };
    });
  });

  if (optionsByPosition.size) {
    throw new Error('import_plan_invalid');
  }

  const referencesByRow = contexts.map(({ account, row, recordedOutcome }) =>
    recordedOutcome ? [] : movementsWithReference(ledger, account, row),
  );
  const claimedIds = new Set(
    referencesByRow.flatMap((movements, index) =>
      contexts[index].row.source.format === 'cfdi' ? [] : movements.flatMap(({ id, voided }) => (voided ? [] : [id])),
    ),
  );
  const classified = contexts.map((context, index): ImportReconciliationRow => {
    const { position, sourceIdentity } = context;
    const match = classifyRow(ledger, context, referencesByRow[index], claimedIds);

    return { position, sourceIdentity, competingPositions: [], candidateIds: [], ...match };
  });
  const rows = classified.map((entry, index): ImportReconciliationRow => {
    if (entry.reason !== 'cfdi_evidence') {
      return entry;
    }

    const planned = plannedCandidates(contexts[index], contexts, classified);

    return planned.length
      ? { ...entry, allowedChoices: ['post', 'skip', 'link'], candidateIds: [...entry.candidateIds, ...planned] }
      : entry;
  });
  const references = contexts.map((context, index) =>
    rows[index].allowedChoices.includes('post') ? referenceKey(context) : undefined,
  );

  return {
    version: 1,
    batch,
    rowOptions: configuredRows,
    rows: rows.map((entry, index) => {
      const reference = references[index];
      const repeated = Boolean(reference && references.some((key, other) => other !== index && reference === key));
      const candidates = new Set(entry.candidateIds);
      const competingPositions = rows.flatMap(({ position, candidateIds }, other) => {
        if (other === index) {
          return [];
        }

        const sameReference = reference !== undefined && reference === references[other];

        return sameReference || candidateIds.some((id) => candidates.has(id)) ? [position] : [];
      });

      if (!competingPositions.length) {
        return entry;
      }

      let reason: ImportReconciliationRow['reason'] = 'competing_match';

      if (entry.reason === 'voided_bank_reference' || entry.reason === 'voided_cfdi_reference') {
        reason = entry.reason;
      } else if (repeated) {
        reason = 'repeated_reference';
      }

      return { ...entry, reason, competingPositions, decision: undefined };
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
  const claimedIds = new Set<string>();
  const recordedReferences = new Set<string>();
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
    const reference = referenceKey({ row: source.rows[row - 1], account });

    if (selected.action !== 'skip' && reference) {
      if (recordedReferences.has(reference)) {
        throw new Error('duplicate_reference');
      }

      recordedReferences.add(reference);
    }

    if (selected.action === 'link') {
      if (claimedIds.has(selected.targetId)) {
        throw new Error('import_target_claimed');
      }

      claimedIds.add(selected.targetId);
    }

    const movementId = optionsByPosition.get(positionKey(entry.position))?.movementId;

    if (selected.action === 'post' && movementId) {
      postedIds.add(movementId);
    }

    return finalizedRow;
  });
  const existingIds = new Set(ledger.movements.map(({ id }) => id));

  if ([...claimedIds].some((id) => !existingIds.has(id) && !postedIds.has(id))) {
    throw new Error('match_invalid');
  }

  return { ...current, rows: finalized };
}

export function importReconciliationPlanDigest(plan: ImportReconciliationPlan): Promise<string> {
  return sha256(canonicalFinanceInput(importReconciliationPlanSchema.parse(plan)));
}

export function hasImportEffects(plan: Pick<ImportReconciliationPlan, 'rows'>, group: number) {
  return plan.rows.some((row) => row.position.group === group && !row.recordedOutcome);
}

export function applyImportDecisions(
  ledger: Ledger,
  approved: FinalizedImportReconciliationPlan,
  accountIds: readonly (string | null)[],
) {
  const { batch, rows, rowOptions } = approved;
  const activeGroups = batch.groups.flatMap((group, index) => {
    if (!hasImportEffects(approved, index + 1)) {
      return [];
    }

    const destination = accountIds[index];

    if (!destination) {
      throw new Error('account_missing');
    }

    return [{ ...group, accountId: destination }];
  });

  if (new Set(activeGroups.map(({ accountId }) => accountId)).size !== activeGroups.length) {
    throw new Error('account_conflict');
  }

  let next = ledger;

  for (const { account, accountId } of activeGroups) {
    if (account && 'name' in account) {
      next = addAccount(next, accountId, accountInput.parse(account));
    }
  }

  const rowOutcomes = rows.map((entry): ImportRowOutcome => {
    const outcome = reconciliationOutcome(entry, rowOptions);

    if (entry.decision?.action === 'post' && 'movementId' in outcome) {
      const { group, row } = entry.position;
      const { kind, date, amountMinor, note } = batch.groups[group - 1].rows[row - 1];
      const movement = movementInput.parse({ kind, date, amountMinor, note, accountId: accountIds[group - 1] });

      next = postMovement(next, outcome.movementId, movement);
    }

    return outcome;
  });

  // Post and categorize bank movements before attaching any linked evidence.
  for (const action of ['post', 'link'] as const) {
    for (const [
      index,
      {
        position: { group, row },
        decision,
      },
    ] of rows.entries()) {
      const outcome = rowOutcomes[index];

      if (decision?.action === action && 'movementId' in outcome) {
        const input = batch.groups[group - 1].rows[row - 1];

        next = attachImportSource(next, ledgerMovement(next, outcome.movementId), input, decision, input.source);
      }
    }
  }

  for (const { accountId, budgets } of activeGroups) {
    next = applyImportBudgets(next, accountId, budgets);
  }

  return { ledger: next, rowOutcomes };
}

export async function applyImportReconciliation(
  ledger: Ledger,
  approved: FinalizedImportReconciliationPlan,
  accountIds: readonly (string | null)[],
  finalPlanDigest?: string,
): Promise<Ledger> {
  if (approved.rows.every(({ recordedOutcome }) => recordedOutcome)) {
    return ledger;
  }

  const digest = await importDigest(approved.batch);

  if (ledger.imports.some((receipt) => receipt.digest === digest && !receipt.rowOutcomes)) {
    return ledger;
  }

  const { ledger: next, rowOutcomes } = applyImportDecisions(ledger, approved, accountIds);
  const planDigest = await (finalPlanDigest ?? importReconciliationPlanDigest(approved));

  return ledgerSchema.parse({
    ...next,
    imports: [...next.imports, { id: approved.batch.requestId, digest, finalPlanDigest: planDigest, rowOutcomes }],
  });
}

function reconciliationOutcome(
  entry: FinalizedImportReconciliationPlan['rows'][number],
  rowOptions: readonly ImportReconciliationRowOptions[],
): ImportRowOutcome {
  if (entry.recordedOutcome) {
    return { ...entry.recordedOutcome, sourceIdentity: entry.sourceIdentity };
  }

  const { position, sourceIdentity, decision } = entry;

  if (!decision) {
    throw new Error('import_decision_required');
  }

  if (decision.action === 'skip') {
    return { sourceIdentity, outcome: 'skip' };
  }

  const movementId =
    decision.action === 'link'
      ? decision.targetId
      : rowOptions.find((option) => positionKey(option.position) === positionKey(position))?.movementId;

  if (!movementId) {
    throw new Error('import_plan_invalid');
  }

  return { sourceIdentity, outcome: decision.action, movementId };
}
