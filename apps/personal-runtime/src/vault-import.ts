import {
  accountInput,
  addAccount,
  applyImportBudgets,
  attachImportSource,
  canonicalFinanceInput,
  classifyImportReconciliation,
  importDigest,
  ledgerMovement,
  ledgerSchema,
  movementInput,
  postMovement,
  validateImportReconciliation,
  type ImportBatch,
  type ImportReconciliationPlan,
  type ImportReconciliationRowOptions,
  type ImportRowOutcome,
  type Ledger,
} from '@nive/finance';

import { hasImportEffects, type RuntimeImportBatch, type RuntimeImportPlan } from './import-plan';

export type ImportSnapshot = { ledger: Ledger; revision: number };

export async function prepareVaultImport({ ledger, revision }: ImportSnapshot, input: RuntimeImportBatch) {
  const rowOptions: ImportReconciliationRowOptions[] = [];
  const batch: ImportBatch = {
    requestId: input.requestId,
    groups: input.groups.map(({ rows, ...group }, index) => ({
      ...group,
      rows: rows.map(({ file, ...row }, rowIndex) => {
        rowOptions.push({
          position: { group: index + 1, row: rowIndex + 1 },
          ...(file && { file: { ...file, kind: 'file', digest: file.digest.toLowerCase() } }),
          movementId: crypto.randomUUID(),
        });

        return row;
      }),
    })),
  };
  const digest = await importDigest(batch);
  const previous = ledger.imports.find(({ id }) => id === batch.requestId);

  if (previous) {
    const matchesFiles = rowOptions.every(({ file }, index) => {
      const saved = previous.rowOutcomes?.[index]?.sourceIdentity;

      return canonicalFinanceInput(file) === canonicalFinanceInput(saved?.kind === 'file' ? saved : undefined);
    });

    if (previous.digest !== digest || !matchesFiles) {
      throw new Error('import_conflict');
    }

    return { status: 'already_applied' } as const;
  }

  if (
    rowOptions.every(({ file }) => !file) &&
    ledger.imports.some((receipt) => receipt.digest === digest && !receipt.rowOutcomes)
  ) {
    return { status: 'already_applied' } as const;
  }

  const reconciliation = await classifyImportReconciliation(ledger, batch, rowOptions);
  const accounts = importAccounts(ledger, reconciliation, () => crypto.randomUUID());
  const unresolved = accounts.flatMap((account, index) =>
    !account && hasImportEffects(reconciliation, index + 1) ? [{ group: index + 1, account: true, rows: [] }] : [],
  );

  if (unresolved.length) {
    return {
      status: 'needs_review',
      unresolved,
      message: 'Choose an active destination account or provide a name, currency and opening amount for a new account.',
    } as const;
  }

  checkDestinations(reconciliation, accounts);

  return {
    status: 'prepared',
    plan: { ...reconciliation, baseRevision: revision, accounts, targets: importTargets(ledger, reconciliation) },
  } as const;
}

export async function reconcileVaultImport(ledger: Ledger, plan: RuntimeImportPlan, finalPlanDigest: string) {
  const { baseRevision: _baseRevision, accounts, targets, ...reviewed } = plan;
  const approved = await validateImportReconciliation(ledger, reviewed);
  const currentAccounts = importAccounts(ledger, approved, (index) => accounts[index]?.id);

  if (
    canonicalFinanceInput(approved) !== canonicalFinanceInput(reviewed) ||
    canonicalFinanceInput(currentAccounts) !== canonicalFinanceInput(accounts) ||
    canonicalFinanceInput(importTargets(ledger, approved)) !== canonicalFinanceInput(targets)
  ) {
    throw new Error('plan_changed');
  }

  checkDestinations(approved, accounts);

  const { batch, rows, rowOptions } = approved;
  const activeGroups = batch.groups.flatMap((group, index) => {
    if (!hasImportEffects(approved, index + 1)) {
      return [];
    }

    const destination = accounts[index];

    if (!destination) {
      throw new Error('account_missing');
    }

    return [{ ...group, accountId: destination.id }];
  });
  let next = ledger;

  for (const { account, accountId } of activeGroups) {
    if (account && 'name' in account) {
      next = addAccount(next, accountId, accountInput.parse(account));
    }
  }

  const rowOutcomes = rows.map((entry): ImportRowOutcome => {
    if (entry.recordedOutcome) {
      return entry.recordedOutcome;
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
        : rowOptions.find((option) => samePosition(option.position, position))?.movementId;

    if (!movementId) {
      throw new Error('import_plan_invalid');
    }

    if (decision.action === 'post') {
      const { group, row } = position;
      const { kind, date, amountMinor, note } = batch.groups[group - 1].rows[row - 1];
      const movement = movementInput.parse({ kind, date, amountMinor, note, accountId: accounts[group - 1]?.id });

      next = postMovement(next, movementId, movement);
    }

    return { sourceIdentity, outcome: decision.action, movementId };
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

  const digest = await importDigest(batch);
  const receipt = { id: batch.requestId, digest, finalPlanDigest, rowOutcomes };

  return ledgerSchema.parse({ ...next, imports: [...next.imports, receipt] });
}

function samePosition(
  left: ImportReconciliationRowOptions['position'],
  right: ImportReconciliationRowOptions['position'],
) {
  return left.group === right.group && left.row === right.row;
}

function checkDestinations(plan: ImportReconciliationPlan, accounts: RuntimeImportPlan['accounts']) {
  const ids = accounts.flatMap((account, index) => (account && hasImportEffects(plan, index + 1) ? [account.id] : []));

  if (new Set(ids).size !== ids.length) {
    throw new Error('account_conflict');
  }
}

function importAccounts(
  ledger: Ledger,
  plan: ImportReconciliationPlan,
  newId: (index: number) => string | undefined,
): RuntimeImportPlan['accounts'] {
  return plan.batch.groups.map(({ account }, index) => {
    if (account && 'id' in account) {
      const saved = ledger.accounts.find(({ id, archived }) => id === account.id && !archived);

      return saved ? { id: saved.id, name: saved.name } : null;
    }

    const proposed = accountInput.safeParse(account);
    const id = proposed.success && hasImportEffects(plan, index + 1) ? newId(index) : undefined;

    return proposed.success && id ? { id, name: proposed.data.name } : null;
  });
}

function importTargets(ledger: Ledger, plan: ImportReconciliationPlan): RuntimeImportPlan['targets'] {
  const candidates = new Set(plan.rows.flatMap(({ candidateIds }) => candidateIds));
  const targets: RuntimeImportPlan['targets'] = ledger.movements.flatMap(({ id, movement: { date, note } }) =>
    candidates.has(id) ? [{ id, date, note }] : [],
  );

  for (const {
    position: { group, row },
    movementId,
  } of plan.rowOptions) {
    if (movementId && candidates.has(movementId)) {
      const { date, note } = plan.batch.groups[group - 1].rows[row - 1];

      if (date) {
        targets.push({ id: movementId, date, note });
      }
    }
  }

  return targets;
}
