import {
  accountInput,
  canonicalFinanceInput,
  applyImportReconciliation,
  classifyImportReconciliation,
  ImportAccountAlreadyCreated,
  importAccountLabel,
  importDigest,
  importReconciliationTargets,
  importReplayDigest,
  isCfdiPaymentGroup,
  needsImportDestination,
  recordImportReplay,
  safeTerminalText,
  validateImportReconciliation,
  type ImportBatch,
  type ImportReconciliationPlan,
  type ImportReconciliationRowOptions,
  type Ledger,
} from '@nive/finance';

import type { RuntimeImportBatch, RuntimeImportPlan } from './import-plan';

export type ImportSnapshot = { ledger: Ledger; revision: number };

export function importAccountReview(error: unknown) {
  if (!(error instanceof ImportAccountAlreadyCreated)) {
    throw error;
  }

  const accounts = error.accounts.map((name) => `“${safeTerminalText(name)}”`).join(', ');
  const destination = error.accounts.length === 1 ? accounts : `the matching account (${accounts})`;

  return {
    status: 'needs_review' as const,
    unresolved: [{ group: error.group, account: true, rows: [] }],
    message: `You already created an account with this import. Choose ${destination} and review the plan again.`,
  };
}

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
    if (previous.digest === digest) {
      const matchesFiles = rowOptions.every(({ file }, index) => {
        const saved = previous.rowOutcomes?.[index]?.sourceIdentity;

        return !file || saved?.kind !== 'file' || canonicalFinanceInput(file) === canonicalFinanceInput(saved);
      });

      if (!matchesFiles) {
        throw new Error('import_conflict');
      }
    } else {
      const replayDigest = await importReplayDigest(digest, rowOptions);

      if (previous.digest !== replayDigest) {
        throw new Error('import_conflict');
      }
    }

    if (batch.groups.some(({ account }) => account && 'name' in account)) {
      await classifyImportReconciliation(ledger, batch, rowOptions);
    }

    const updated = await recordImportReplay(ledger, batch, rowOptions);

    return { status: 'already_applied', updated } as const;
  }

  const reconciliation = await classifyImportReconciliation(ledger, batch, rowOptions);
  const accounts = importAccounts(ledger, reconciliation, () => crypto.randomUUID());
  const unresolved = accounts.flatMap((account, index) =>
    !account && needsImportDestination(reconciliation, index + 1)
      ? [{ group: index + 1, account: true, rows: [] }]
      : [],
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
    plan: {
      ...reconciliation,
      baseRevision: revision,
      accounts,
      targets: importReconciliationTargets(ledger, reconciliation),
    },
  } as const;
}

export async function reconcileVaultImport(ledger: Ledger, plan: RuntimeImportPlan, finalPlanDigest: string) {
  const { baseRevision: _baseRevision, accounts, targets, ...reviewed } = plan;
  const approved = await validateImportReconciliation(ledger, reviewed);
  const currentAccounts = importAccounts(ledger, approved, (index) => accounts[index]?.id);

  if (
    canonicalFinanceInput(approved) !== canonicalFinanceInput(reviewed) ||
    canonicalFinanceInput(currentAccounts) !== canonicalFinanceInput(accounts) ||
    canonicalFinanceInput(importReconciliationTargets(ledger, approved)) !== canonicalFinanceInput(targets)
  ) {
    throw new Error('plan_changed');
  }

  checkDestinations(approved, accounts);

  return applyImportReconciliation(
    ledger,
    approved,
    accounts.map((account) => account?.id ?? null),
    finalPlanDigest,
  );
}

function checkDestinations(plan: ImportReconciliationPlan, accounts: RuntimeImportPlan['accounts']) {
  const ids = accounts.flatMap((account, index) =>
    account && needsImportDestination(plan, index + 1) ? [account.id] : [],
  );

  if (new Set(ids).size !== ids.length) {
    throw new Error('account_conflict');
  }
}

function importAccounts(
  ledger: Ledger,
  plan: ImportReconciliationPlan,
  newId: (index: number) => string | undefined,
): RuntimeImportPlan['accounts'] {
  return plan.batch.groups.map((group, index) => {
    const { account } = group;

    const destination = account && 'id' in account ? account.id : undefined;

    if (destination) {
      const saved = ledger.accounts.find(({ id }) => id === destination);

      return saved && (!saved.archived || isCfdiPaymentGroup(group))
        ? { id: saved.id, name: importAccountLabel(ledger.accounts, saved) }
        : null;
    }

    const proposed = accountInput.safeParse(account);
    const id =
      proposed.success && !plan.batchEffectsRecorded && needsImportDestination(plan, index + 1)
        ? newId(index)
        : undefined;

    return proposed.success && id ? { id, name: proposed.data.name } : null;
  });
}
