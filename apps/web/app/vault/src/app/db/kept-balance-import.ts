import {
  applyImportReconciliation,
  canonicalFinanceInput,
  distinctLedgerLabel,
  importReconciliationTargets,
  validateImportReconciliation,
  type ImportReconciliationPlan,
  type Ledger,
} from '@nive/finance';

export type KeptBalanceImport = {
  plan: ImportReconciliationPlan;
  accountIds: (string | null)[];
  balanceDate: string;
};

export function startingBalanceChanges(before: Ledger, after: Ledger, kept?: KeptBalanceImport) {
  const openings = new Map(before.accounts.map(({ id, openingMinor }) => [id, openingMinor]));

  kept?.plan.batch.groups.forEach(({ account }, index) => {
    const id = kept.accountIds[index];

    if (id && !openings.has(id) && account && 'openingMinor' in account && account.openingMinor !== null) {
      openings.set(id, account.openingMinor);
    }
  });

  return after.accounts.flatMap((account) => {
    const { id, currency, openingMinor } = account;
    const previous = openings.get(id);

    if (previous === undefined || previous === openingMinor) {
      return [];
    }

    return [
      { id, name: distinctLedgerLabel(after.accounts, account), currency, before: previous, after: openingMinor },
    ];
  });
}

export async function replayKeptBalanceImport(
  { base, proposal, balanceImport }: { base: Ledger; proposal: Ledger; balanceImport: KeptBalanceImport },
  latest: Ledger,
): Promise<Ledger | undefined> {
  const { plan, accountIds, balanceDate } = balanceImport;
  const { requestId, paymentsInCurrentBalance } = plan.batch;
  const receipt = proposal.imports.find(({ id }) => id === requestId);

  if (!paymentsInCurrentBalance || !receipt?.finalPlanDigest || base.imports.some(({ id }) => id === requestId)) {
    return;
  }

  const saved = latest.imports.find(({ id }) => id === requestId);

  if (saved) {
    return saved.digest === receipt.digest && saved.finalPlanDigest === receipt.finalPlanDigest ? latest : undefined;
  }

  try {
    const current = await validateImportReconciliation(latest, plan);

    if (
      canonicalFinanceInput(plan) !== canonicalFinanceInput(current) ||
      canonicalFinanceInput(importReconciliationTargets(base, plan)) !==
        canonicalFinanceInput(importReconciliationTargets(latest, current))
    ) {
      return;
    }

    const next = await applyImportReconciliation(latest, current, accountIds, receipt.finalPlanDigest, balanceDate);

    if (next !== latest && next.imports.some(({ id }) => id === requestId)) {
      return next;
    }
  } catch {
    // The kept copy remains available when its reviewed choices are no longer valid.
  }

  return undefined;
}
