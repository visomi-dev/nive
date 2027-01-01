import { retainPersonalMerchantIssuer } from './personal-merchants';
import { merchantExpenseMatch, merchantMatcher, merchantWritesEnabled } from './merchants';
import { applyCfdiPayment, recordPendingInvoice } from './import-cfdi-settlement';
import { requireLedgerMovementCapacity } from './ledger-capacity';
import { canonicalFinanceInput, sha256 } from './digest';
import {
  ImportAccountAlreadyCreated,
  importAccountSourceDigest,
  importAccountSourceKey,
  invoiceHasCfdiPayment,
  occurrenceKey,
  readRecordedOutcomes,
  type MovementImportSource,
} from './import-evidence';
import {
  classifyImportReconciliation,
  importReconciliationPlanDigest,
  type FinalizedImportReconciliationPlan,
  type ImportReconciliationPlan,
  type ImportReconciliationRowOptions,
} from './import-reconciliation';
import {
  applyImportBudgets,
  attachImportSource,
  canPostImportMovement,
  importDigest,
  importTransferEndpoints,
  type ImportBatch,
  type ImportRow,
} from './imports';
import {
  accountInput,
  addAccount,
  editMovement,
  ledgerAccount,
  ledgerMovement,
  ledgerSchema,
  movementInput,
  movementRecord,
  validateMovement,
  type ImportRowOutcome,
  type ImportSourceIdentity,
  type Ledger,
} from './ledger';

export function importReplayDigest(batchDigest: string, rowOptions: readonly ImportReconciliationRowOptions[]) {
  const files = rowOptions
    .filter(({ file }) => file)
    .map(({ position, file }) => ({ position, file }))
    .sort((left, right) => left.position.group - right.position.group || left.position.row - right.position.row);

  // Reserve the request without turning a file replay into a legacy whole-batch match.
  return sha256(canonicalFinanceInput({ batchDigest, files }));
}

export function hasImportEffects(plan: ImportReconciliationPlan, group: number) {
  const { account, budgets } = plan.batch.groups[group - 1];

  return (
    plan.rows.some((row) => row.position.group === group && row.reason !== 'replay') ||
    (!plan.batchEffectsRecorded && Boolean(budgets.length || (account && 'name' in account)))
  );
}

export function needsImportDestination(plan: ImportReconciliationPlan, group: number) {
  const { account } = plan.batch.groups[group - 1];

  if (plan.batchEffectsRecorded && account && 'name' in account) {
    // An unlinked payment settles invoices in their own accounts. The proposal supplies the currency.
    return plan.rows.some(
      ({ position, decision, allowedChoices }) =>
        position.group === group &&
        (decision
          ? decision.action === 'post' || decision.action === 'link'
          : allowedChoices.includes('post') || allowedChoices.includes('link')),
    );
  }

  return hasImportEffects(plan, group);
}

export function applyImportDecisions(
  ledger: Ledger,
  approved: FinalizedImportReconciliationPlan,
  accountIds: readonly (string | null)[],
) {
  const { batch } = approved;
  const activeGroups = batch.groups.flatMap((group, index) => {
    if (!needsImportDestination(approved, index + 1)) {
      return [];
    }

    const destination = accountIds[index];

    if (!destination || (approved.batchEffectsRecorded && group.account && 'name' in group.account)) {
      throw new Error('account_missing');
    }

    if (group.account && 'id' in group.account && group.account.id !== destination) {
      throw new Error('account_conflict');
    }

    return [{ ...group, accountId: destination, group: index + 1 }];
  });

  if (new Set(activeGroups.map(({ accountId }) => accountId)).size !== activeGroups.length) {
    throw new Error('account_conflict');
  }

  let next = ledger;

  const createdAccounts = [];

  for (const { account, accountId, group } of activeGroups) {
    if (account && 'name' in account) {
      next = addAccount(next, accountId, accountInput.parse(account));
      createdAccounts.push({ accountId, group });
    }
  }

  const posted = postImportRows(next, approved, accountIds);

  next = attachReviewedSources(posted.ledger, approved, accountIds, posted.rowOutcomes);
  next = settleImportRows(next, approved, accountIds);

  for (const { accountId, budgets } of activeGroups) {
    if (!approved.batchEffectsRecorded) {
      next = applyImportBudgets(next, accountId, budgets);
    }
  }

  return { ledger: next, rowOutcomes: posted.rowOutcomes, createdAccounts };
}

function settleImportRows(
  ledger: Ledger,
  { batch, rows }: FinalizedImportReconciliationPlan,
  accountIds: readonly (string | null)[],
) {
  let next = ledger;

  for (const {
    position: { group, row },
    decision,
  } of rows) {
    const { account, rows: inputs } = batch.groups[group - 1];
    const input = inputs[row - 1];

    if (input.cfdi?.type !== 'payment' || !decision || (decision.action !== 'settle' && decision.action !== 'link')) {
      continue;
    }

    const accountId = accountIds[group - 1];
    const currency = accountId
      ? ledgerAccount(next, accountId).currency
      : account && 'name' in account && account.currency;
    const link = decision.action === 'link' && accountId ? { accountId, movementId: decision.targetId } : undefined;

    if (!currency || (decision.action === 'link' && !link)) {
      throw new Error('account_missing');
    }

    next = applyCfdiPayment(next, input, currency, link);
  }

  return next;
}

function postImportRows(
  ledger: Ledger,
  { batch, rows, rowOptions }: FinalizedImportReconciliationPlan,
  accountIds: readonly (string | null)[],
) {
  let next = ledger;

  for (const entry of rows) {
    const { group, row } = entry.position;
    const input = batch.groups[group - 1].rows[row - 1];
    const accountId = accountIds[group - 1];

    if (accountId && entry.decision?.action === 'post' && input.cfdi?.type === 'pending') {
      next = recordPendingInvoice(next, input, accountId);
    }
  }

  const posted: Ledger['movements'] = [];
  const match = merchantWritesEnabled && ledger.merchants?.length ? merchantMatcher(ledger.merchants) : undefined;
  const ids = new Set(next.movements.map(({ id }) => id));
  const movementIds = new Map(
    rowOptions.map(({ position, movementId }) => [`${position.group}:${position.row}`, movementId]),
  );
  const rowOutcomes = rows.map((entry): ImportRowOutcome => {
    const { group, row } = entry.position;
    const input = batch.groups[group - 1].rows[row - 1];
    const { cfdi } = input;
    const action = entry.decision?.action;

    if (action === 'post' && cfdi?.type === 'pending') {
      return { sourceIdentity: entry.sourceIdentity, outcome: 'pending' };
    }

    const outcome = reconciliationOutcome(entry, movementIds, input);

    if (!action || action === 'skip' || !('movementId' in outcome)) {
      return outcome;
    }

    const accountId = accountIds[group - 1];

    if (action === 'post') {
      if (!canPostImportMovement(input)) {
        throw new Error('import_decision_invalid');
      }

      if (ids.has(outcome.movementId)) {
        throw new Error('movement_conflict');
      }

      ids.add(outcome.movementId);
      posted.push(statementMovement(next, input, accountId, outcome.movementId, match));
    }

    return outcome;
  });

  requireLedgerMovementCapacity(next, posted.length);

  return {
    ledger: posted.length ? { ...next, movements: [...next.movements, ...posted] } : next,
    rowOutcomes,
  };
}

function statementMovement(
  ledger: Ledger,
  input: ImportBatch['groups'][number]['rows'][number],
  accountId: string | null,
  movementId: string,
  match?: ReturnType<typeof merchantMatcher>,
) {
  const { kind, date, amountMinor, note, transfer } = input;
  const endpoints = accountId && transfer ? importTransferEndpoints(accountId, transfer) : { accountId };
  const issuer = kind === 'expense' && match ? input.merchantIssuer : undefined;
  const merchantId = issuer && match ? merchantExpenseMatch(match, note, issuer).automatic : undefined;
  const movement = movementInput.safeParse({
    kind,
    date,
    amountMinor,
    note,
    ...endpoints,
    ...(input.items && { items: input.items }),
    ...(merchantId && { merchantId }),
  });

  if (!movement.success) {
    throw new Error('import_decision_invalid');
  }

  validateMovement(ledger, movement.data);

  return movementRecord.parse({
    id: movementId,
    movement: movement.data,
    ...(input.category && { category: input.category }),
    sources: [statementSource(input, accountId)],
    ...(issuer && { merchantIssuer: issuer }),
  });
}

function attachReviewedSources(
  ledger: Ledger,
  { batch, rows }: FinalizedImportReconciliationPlan,
  accountIds: readonly (string | null)[],
  rowOutcomes: ImportRowOutcome[],
) {
  let next = ledger;
  const match = merchantWritesEnabled && ledger.merchants?.length ? merchantMatcher(ledger.merchants) : undefined;

  for (const [
    index,
    {
      position: { group, row },
      decision,
    },
  ] of rows.entries()) {
    const outcome = rowOutcomes[index];
    const input = batch.groups[group - 1].rows[row - 1];

    if (!canPostImportMovement(input) || decision?.action !== 'link' || !('movementId' in outcome)) {
      continue;
    }

    const target = ledgerMovement(next, decision.targetId);
    const source = statementSource(input, accountIds[group - 1]);

    if (input.items?.length && target.movement.kind === 'expense' && target.movement.items === undefined) {
      next = editMovement(next, target.id, { items: input.items });
    }

    next = retainPersonalMerchantIssuer(next, target.id, input.merchantIssuer, match);

    if (rows[index].reason !== 'cfdi_items_available') {
      next = attachImportSource(next, ledgerMovement(next, target.id), input, decision, source);
    }
  }

  return next;
}

function statementSource(input: ImportRow, accountId: string | null): MovementImportSource {
  const { source, transfer, date, amountMinor } = input;

  return transfer && date && amountMinor && accountId
    ? { ...source, transfer: { ...transfer, accountId, date, amountMinor } }
    : source;
}

export async function applyImportReconciliation(
  ledger: Ledger,
  approved: FinalizedImportReconciliationPlan,
  accountIds: readonly (string | null)[],
  finalPlanDigest?: string,
): Promise<Ledger> {
  const digest = await importDigest(approved.batch);

  if (
    ledger.imports.some(
      (receipt) =>
        receipt.digest === digest && receipt.finalPlanDigest !== undefined && receipt.rowOutcomes === undefined,
    )
  ) {
    return ledger;
  }

  const effects = approved.batch.groups.some((_, index) => hasImportEffects(approved, index + 1));
  const fullBatch = effects && !approved.batchEffectsRecorded;
  const {
    ledger: next,
    rowOutcomes,
    createdAccounts,
  } = effects ? applyImportDecisions(ledger, approved, accountIds) : { ledger, rowOutcomes: [], createdAccounts: [] };
  // Full receipts already represent batch identities through their ordered rows.
  const outcomes = fullBatch
    ? rowOutcomes
    : [
        ...rowOutcomes.filter((_, index) => !approved.rows[index].recordedOutcome),
        ...missingImportAliases(ledger, approved, digest),
      ];

  if (!outcomes.length) {
    return next;
  }

  const planDigest = await (finalPlanDigest ?? importReconciliationPlanDigest(approved));
  const receiptDigest = await (fullBatch ? digest : importReplayDigest(digest, approved.rowOptions));

  const accountSources = await Promise.all(
    createdAccounts.flatMap(({ accountId, group }) => {
      const sources = new Set(
        approved.rows.flatMap(({ position, sourceIdentity, decision }) => {
          if (position.group !== group || !decision) {
            return [];
          }

          if (decision.action === 'settle') {
            const { source } = approved.batch.groups[group - 1].rows[position.row - 1];

            // An unlinked payment settles invoices in their own accounts.
            if (
              !next.pendingCfdi?.some(
                (invoice) => invoice.accountId === accountId && invoiceHasCfdiPayment(invoice, source),
              )
            ) {
              return [];
            }
          }

          return [importAccountSourceKey(sourceIdentity)];
        }),
      );

      return [...sources].map(async (source) => {
        const sourceDigest = await importAccountSourceDigest(source);

        return { requestId: crypto.randomUUID(), digest: sourceDigest, results: [{ accountId }] };
      });
    }),
  );

  return ledgerSchema.parse({
    ...next,
    ...(accountSources.length && { history: [...(next.history ?? []), ...accountSources] }),
    imports: [
      ...next.imports,
      { id: approved.batch.requestId, digest: receiptDigest, finalPlanDigest: planDigest, rowOutcomes: outcomes },
    ],
  });
}

export async function recordImportReplay(
  ledger: Ledger,
  batch: ImportBatch,
  rowOptions: readonly ImportReconciliationRowOptions[],
): Promise<Ledger> {
  const digest = await importDigest(batch);
  const replay = await classifyImportReconciliation(
    ledger,
    batch,
    rowOptions.map(({ position, file }) => ({ position, file })),
  ).catch((error: unknown) => {
    // The caller already verified the approval for this saved request.
    if (error instanceof ImportAccountAlreadyCreated) {
      return null;
    }

    throw error;
  });
  const aliases = replay ? missingImportAliases(ledger, replay, digest) : [];

  if (!aliases.length) {
    return ledger;
  }

  const receiptDigest = await importReplayDigest(digest, rowOptions);

  // Keep the original request receipt and its approval binding intact.
  return ledgerSchema.parse({
    ...ledger,
    imports: [...ledger.imports, { id: crypto.randomUUID(), digest: receiptDigest, rowOutcomes: aliases }],
  });
}

function missingImportAliases(ledger: Ledger, { batch, rows, rowOptions }: ImportReconciliationPlan, digest: string) {
  const { outcomes } = readRecordedOutcomes(ledger, batch, digest, rowOptions);

  return rows.flatMap(({ position, sourceIdentity, recordedOutcome }): ImportRowOutcome[] => {
    if (!recordedOutcome) {
      return [];
    }

    const batchIdentity = { kind: 'batch' as const, digest, position };
    const identities: ImportSourceIdentity[] =
      sourceIdentity.kind === 'file' ? [sourceIdentity, batchIdentity] : [batchIdentity];

    return identities.flatMap((identity) =>
      outcomes.has(occurrenceKey(identity)) ? [] : [{ ...recordedOutcome, sourceIdentity: identity }],
    );
  });
}

function reconciliationOutcome(
  entry: FinalizedImportReconciliationPlan['rows'][number],
  movementIds: ReadonlyMap<string, string | undefined>,
  { source, transfer }: ImportRow,
): ImportRowOutcome {
  if (entry.recordedOutcome) {
    return { ...entry.recordedOutcome, sourceIdentity: entry.sourceIdentity };
  }

  const { position, sourceIdentity, decision } = entry;
  const transferSide = transfer?.side;

  if (!decision) {
    throw new Error('import_decision_required');
  }

  if (decision.action === 'skip') {
    if (source.format === 'cfdi') {
      return { sourceIdentity, outcome: 'deferred' };
    }

    const movementId = entry.transferReferenceTargetId;

    return {
      sourceIdentity,
      outcome: 'skip',
      ...(movementId && transferSide && { transferClaim: { movementId, side: transferSide } }),
    };
  }

  if (decision.action === 'settle') {
    return { sourceIdentity, outcome: 'settled' };
  }

  const movementId =
    decision.action === 'link' ? decision.targetId : movementIds.get(`${position.group}:${position.row}`);

  if (!movementId) {
    throw new Error('import_plan_invalid');
  }

  return { sourceIdentity, outcome: decision.action, movementId, ...(transferSide && { transferSide }) };
}
