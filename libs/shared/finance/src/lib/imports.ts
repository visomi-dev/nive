import { z } from 'zod';

import { budgetLinePeriod } from './budget-period';
import { canonicalFinanceInput, reviewLine, sha256 } from './digest';
import {
  accountInput,
  addAccount,
  budgetLine,
  categorizeMovement,
  categoryMovements,
  currency,
  importSource,
  ledgerAccount,
  ledgerSchema,
  movementInput,
  periodBudget,
  setBudget,
  positiveMinor,
  postMovement,
  type ImportSource,
  type Ledger,
} from './ledger';

export const importRow = z.strictObject({
  source: importSource,
  kind: z.enum(['expense', 'income']).nullable(),
  date: z.iso.date().nullable(),
  currency: currency.nullable(),
  amountMinor: positiveMinor.nullable(),
  note: z.string().trim().max(140),
  category: z.string().trim().min(1).max(80).nullable(),
  needsReview: z.boolean(),
});
export type ImportRow = z.infer<typeof importRow>;

export const importGroup = z.strictObject({
  account: z
    .union([
      z.strictObject({ id: z.uuid() }),
      z.strictObject({
        name: accountInput.shape.name.nullable(),
        currency: currency.nullable(),
        openingMinor: accountInput.shape.openingMinor.nullable(),
      }),
    ])
    .nullable(),
  rows: z.array(importRow).min(1).max(50),
  budgets: z.array(budgetLine).max(36),
});
export type ImportGroup = z.infer<typeof importGroup>;
export const importInput = z
  .strictObject({
    requestId: z.uuid(),
    groups: z.array(importGroup).min(1).max(8),
  })
  .refine((batch) => batch.groups.reduce((sum, group) => sum + group.rows.length, 0) <= 50);
export type ImportBatch = z.infer<typeof importInput>;

export const importPlanSchema = z.strictObject({
  batch: importInput,
  baseDigest: z.hash('sha256'),
  skipped: z.array(z.array(z.number().int().min(1).max(50)).max(50)).max(8),
  receiptOnly: z.boolean(),
});
export type ImportPlan = z.infer<typeof importPlanSchema>;

export function serializeImportPlan(plan: ImportPlan): string {
  return canonicalFinanceInput(importPlanSchema.parse(plan));
}

export function importPlanDigest(plan: ImportPlan): Promise<string> {
  return sha256(serializeImportPlan(plan));
}

export function importPlanSummary(plan: ImportPlan): string {
  const rows = plan.batch.groups.reduce((sum, group) => sum + group.rows.length, 0);
  const skipped = plan.skipped.reduce((sum, group) => sum + group.length, 0);

  if (plan.receiptOnly) {
    return 'Record this request for an import already in the vault';
  }

  const accounts = plan.batch.groups.filter(({ account }) => account && 'name' in account).length;
  const budgets = plan.batch.groups.reduce((sum, group) => sum + group.budgets.length, 0);

  return `Post ${rows - skipped} rows, skip ${skipped} duplicates, create ${accounts} accounts, set ${budgets} budgets`;
}

export function importPlanListing(plan: ImportPlan): string[] {
  return plan.batch.groups.flatMap(({ account, rows, budgets }, index) => [
    `Group ${index + 1} · ${reviewLine(account)}`,
    ...rows.map((row, i) => {
      const action = plan.skipped[index]?.includes(i + 1) ? 'Skip duplicate' : 'Post';

      return `${action} · ${i + 1} · ${reviewLine(row)}`;
    }),
    ...budgets.map((budget) => `${plan.receiptOnly ? 'Skip budget' : 'Set budget'} · ${reviewLine(budget)}`),
  ]);
}

export function importDigest(batch: ImportBatch): Promise<string> {
  return sha256(JSON.stringify(importInput.parse(batch).groups));
}

export function sameImportReference(left: ImportSource, right: ImportSource): boolean {
  return Boolean(
    left.reference &&
    left.reference.toLowerCase() === right.reference?.toLowerCase() &&
    (left.format === 'cfdi') === (right.format === 'cfdi'),
  );
}

export function matchesImportMovement(
  row: ImportRow,
  movement: { kind: ImportRow['kind'] | 'transfer'; amountMinor: string | null; date: string | null },
  sources: readonly ImportSource[] = [],
): boolean {
  const invoice = row.source.format === 'cfdi';
  const compatibleReference =
    invoice ||
    !row.source.reference ||
    sources.every((source) => source.format === 'cfdi' || !source.reference) ||
    sources.some((source) => sameImportReference(row.source, source));
  const compatibleDate = invoice || movement.date === row.date;

  return (
    row.kind !== null &&
    row.amountMinor !== null &&
    row.date !== null &&
    movement.date !== null &&
    movement.kind === row.kind &&
    movement.amountMinor === row.amountMinor &&
    compatibleDate &&
    compatibleReference
  );
}

export function importMatches(ledger: Ledger, accountId: string, row: ImportRow) {
  const account = ledger.accounts.find((item) => item.id === accountId);

  if (row.currency !== account?.currency) {
    return [];
  }

  return ledger.movements.filter(
    ({ movement, sources, voided }) =>
      !voided && movement.accountId === accountId && matchesImportMovement(row, movement, sources),
  );
}

function findImportReference(ledger: Ledger, accountId: string, source: ImportSource) {
  return ledger.movements.find(
    (entry) =>
      entry.movement.accountId === accountId && entry.sources?.some((other) => sameImportReference(other, source)),
  );
}

export function hasImportReference(ledger: Ledger, accountId: string, source: ImportSource): boolean {
  return findImportReference(ledger, accountId, source) !== undefined;
}

export type ImportDecision = { action: 'post' | 'skip' | 'link'; targetId?: string };
export type ReviewedRow = { id: string; row: ImportRow; decision: ImportDecision };

export type ReviewedGroup = {
  accountId: string;
  account: z.infer<typeof accountInput> | null;
  rows: ReviewedRow[];
  budgets: ImportGroup['budgets'];
};

function previousImport(ledger: Ledger, batch: ImportBatch, digest: string) {
  const previous = ledger.imports.find((receipt) => receipt.id === batch.requestId);

  if (previous) {
    if (previous.digest !== digest) {
      throw new Error('import_conflict');
    }

    return 'request';
  }

  if (ledger.imports.some((item) => item.digest === digest)) {
    return 'batch';
  }

  return undefined;
}

export function reviewImport(ledger: Ledger, batch: ImportBatch, digest: string, groups: ReviewedGroup[]): Ledger {
  if (previousImport(ledger, batch, digest)) {
    return ledger;
  }

  if (groups.length !== batch.groups.length || new Set(groups.map((group) => group.accountId)).size !== groups.length) {
    throw new Error('account_conflict');
  }

  const reviewed = groups.reduce((next, group, index) => reviewGroup(next, batch.groups[index], group), ledger);

  return recordImport(reviewed, batch.requestId, digest);
}

function recordImport(ledger: Ledger, id: string, digest: string) {
  return ledgerSchema.parse({ ...ledger, imports: [...ledger.imports, { id, digest }] });
}

export async function stageVaultImport(ledger: Ledger, batch: ImportBatch, newId: () => string) {
  const digest = await importDigest(batch);
  const previous = previousImport(ledger, batch, digest);

  if (previous === 'request') {
    return { status: 'already_applied' } as const;
  }

  const receiptOnly = previous === 'batch';
  const baseDigest = await sha256(canonicalFinanceInput(ledger));

  if (receiptOnly) {
    const skipped = batch.groups.map(({ rows }) => rows.map((_, index) => index + 1));

    return {
      status: 'prepared',
      plan: { batch, baseDigest, skipped, receiptOnly },
      ledger: recordImport(ledger, batch.requestId, digest),
    } as const;
  }

  const groups = batch.groups.map((group) => stageImportGroup(ledger, group, newId));
  const unresolved = groups.flatMap((group, index) =>
    'unresolved' in group ? [{ group: index + 1, ...group.unresolved }] : [],
  );

  if (unresolved.length) {
    return { status: 'needs_review', unresolved } as const;
  }

  const reviewed = groups.flatMap((group) => ('reviewed' in group ? [group.reviewed] : []));
  const skipped = reviewed.map(({ rows }) =>
    rows.flatMap(({ decision }, index) => (decision.action === 'skip' ? [index + 1] : [])),
  );

  return {
    status: 'prepared',
    plan: { batch, baseDigest, skipped, receiptOnly },
    ledger: reviewImport(ledger, batch, digest, reviewed),
  } as const;
}

function incompleteImportRow(row: ImportRow): boolean {
  return row.needsReview || !row.kind || !row.date || !row.currency || !row.amountMinor || !row.category;
}

function stageImportGroup(
  ledger: Ledger,
  group: ImportGroup,
  newId: () => string,
): { reviewed: ReviewedGroup } | { unresolved: { account: boolean; rows: number[] } } {
  const reference = group.account;
  const existing = reference && 'id' in reference ? reference : undefined;
  const account = existing ? null : accountInput.safeParse(reference).data;

  if (!existing && !account) {
    const rows = group.rows.flatMap((row, index) => (incompleteImportRow(row) ? [index + 1] : []));

    return { unresolved: { account: true, rows } };
  }

  const accountId = existing?.id ?? newId();
  let staged = account ? addAccount(ledger, accountId, account) : ledger;
  const destination = ledgerAccount(staged, accountId);
  const unresolved: number[] = [];
  const rows = group.rows.flatMap((row, index): ReviewedRow[] => {
    if (hasImportReference(staged, accountId, row.source)) {
      return [{ id: newId(), row, decision: { action: 'skip' } }];
    }

    if (incompleteImportRow(row) || row.source.format === 'cfdi' || importMatches(staged, accountId, row).length) {
      unresolved.push(index + 1);

      return [];
    }

    const reviewed: ReviewedRow = { id: newId(), row, decision: { action: 'post' } };

    staged = applyImportRow(staged, destination, reviewed, row.source);

    return [reviewed];
  });

  return unresolved.length
    ? { unresolved: { account: false, rows: unresolved } }
    : { reviewed: { accountId, account: account ?? null, rows, budgets: group.budgets } };
}

export function reviewGroup(ledger: Ledger, batch: ImportGroup, group: ReviewedGroup): Ledger {
  const { accountId, account, rows, budgets } = group;
  let next = account ? addAccount(ledger, accountId, account) : ledger;
  const destination = next.accounts.find(({ id }) => id === accountId);

  if (!destination || rows.length !== batch.rows.length) {
    throw new Error('account_missing');
  }

  // Resolve posted rows first so an invoice may precede its bank charge in the attachments.
  const ordered = [...rows.entries()].sort(
    ([, left], [, right]) => Number(left.decision.action === 'link') - Number(right.decision.action === 'link'),
  );
  const linkedBankTargets = new Set<string>();

  for (const [index, reviewed] of ordered) {
    const { source } = batch.rows[index];
    const { action, targetId } = reviewed.decision;

    if (action === 'link' && source.format !== 'cfdi' && targetId) {
      if (linkedBankTargets.has(targetId)) {
        throw new Error('match_invalid');
      }

      linkedBankTargets.add(targetId);
    }

    if (reviewed.decision.action !== 'skip') {
      next = applyImportRow(next, destination, reviewed, source);
    }
  }

  return ledgerSchema.parse(applyImportBudgets(next, accountId, budgets));
}

function checkImportCurrency(row: ImportRow, destination: Ledger['accounts'][number]['currency']): void {
  if (row.currency !== destination) {
    throw new Error('currency_mismatch');
  }
}

function applyImportRow(
  ledger: Ledger,
  { id: accountId, currency: accountCurrency }: Ledger['accounts'][number],
  { id, row, decision }: ReviewedRow,
  source: ImportSource,
): Ledger {
  checkImportCurrency(row, accountCurrency);

  const movement = movementInput.parse({
    kind: row.kind,
    accountId,
    amountMinor: row.amountMinor,
    date: row.date,
    note: row.note,
  });
  const existing = findImportReference(ledger, accountId, source);

  if (existing && (decision.action !== 'link' || existing.id !== decision.targetId)) {
    throw new Error('duplicate_reference');
  }

  const next = decision.action === 'post' ? postMovement(ledger, id, movement, row.category ?? undefined) : ledger;
  const targetId = decision.action === 'link' ? decision.targetId : id;
  const target = next.movements.find((entry) => entry.id === targetId);

  if (
    !target ||
    target.voided ||
    target.movement.accountId !== accountId ||
    !matchesImportMovement({ ...row, source }, target.movement, target.sources)
  ) {
    throw new Error('match_invalid');
  }

  return attachImportSource(next, target, source, row.category);
}

function attachImportSource(
  ledger: Ledger,
  target: Ledger['movements'][number],
  source: ImportSource,
  category: string | null,
): Ledger {
  if (target.category && category && target.category !== category) {
    throw new Error('category_conflict');
  }

  const categorized = !target.category && category ? categorizeMovement(ledger, target.id, category) : ledger;
  const sources = target.sources ?? [];
  const linked = sources.some((item) => JSON.stringify(item) === JSON.stringify(source));

  if (linked) {
    return categorized;
  }

  return {
    ...categorized,
    movements: categorized.movements.map((entry) =>
      entry.id === target.id ? { ...entry, sources: [...sources, source] } : entry,
    ),
  };
}

function applyImportBudgets(ledger: Ledger, accountId: string, budgets: ImportGroup['budgets']): Ledger {
  const seen = new Set<string>();
  let next = ledger;

  for (const budget of budgets) {
    const value = periodBudget.parse({ ...budget, accountId });
    const { start } = budgetLinePeriod(value);
    const key = JSON.stringify([start, value.category]);
    const hasBasis = categoryMovements(ledger, accountId, value.category, value.basisMonths).length > 0;

    if (
      seen.has(key) ||
      value.basisMonths.some((month) => month >= start.slice(0, 7)) ||
      new Set(value.basisMonths).size !== value.basisMonths.length ||
      !hasBasis
    ) {
      throw new Error('budget_basis_invalid');
    }

    seen.add(key);
    next = setBudget(next, value);
  }

  return next;
}
