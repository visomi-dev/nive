import { z } from 'zod';

import { maxPersonalImportRows } from './import-limits';
import { budgetLinePeriod } from './budget-period';
import { cfdiEvidence } from './cfdi-evidence';
import { canonicalFinanceInput, reviewLine, sha256 } from './digest';
import {
  accountInput,
  addAccount,
  budgetLine,
  currency,
  importSource,
  ledgerAccount,
  ledgerSchema,
  movementInput,
  periodBudget,
  setBudget,
  positiveMinor,
  postMovement,
  transferImportSide,
  type ImportSource,
  type Ledger,
  type MovementImportSource,
} from './ledger';
import { categoryMovements } from './ledger-queries';

export const importRow = z.strictObject({
  source: importSource,
  kind: z.enum(['expense', 'income', 'transfer']).nullable(),
  date: z.iso.date().nullable(),
  currency: currency.nullable(),
  amountMinor: positiveMinor.nullable(),
  note: z.string().trim().max(140),
  category: z.string().trim().min(1).max(80).nullable(),
  needsReview: z.boolean(),
  cfdi: cfdiEvidence.optional(),
  cfdiNeedsOwnerRfc: z.literal(true).optional(),
  transfer: z.strictObject({ side: transferImportSide, counterpartyAccountId: z.uuid() }).optional(),
});
export type ImportRow = z.infer<typeof importRow>;

export function canPostImportMovement({ source, cfdi }: ImportRow): boolean {
  return source.format === 'cfdi' ? cfdi?.type === 'standalone' : !cfdi;
}

export function importTransferEndpoints<T extends string | number>(
  statementAccountId: T,
  { side, counterpartyAccountId }: NonNullable<ImportRow['transfer']>,
) {
  return side === 'debit'
    ? { accountId: statementAccountId, destinationId: counterpartyAccountId }
    : { accountId: counterpartyAccountId, destinationId: statementAccountId };
}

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
  rows: z.array(importRow).min(1).max(maxPersonalImportRows),
  budgets: z.array(budgetLine).max(36),
});
export type ImportGroup = z.infer<typeof importGroup>;

export function isCfdiPaymentGroup({ rows, budgets }: Pick<ImportGroup, 'rows' | 'budgets'>): boolean {
  return !budgets.length && rows.every(({ cfdi, source }) => cfdi?.type === 'payment' && source.format === 'cfdi');
}
export const importInput = z
  .strictObject({
    requestId: z.uuid(),
    groups: z.array(importGroup).min(1).max(8),
  })
  .refine((batch) => batch.groups.reduce((sum, group) => sum + group.rows.length, 0) <= maxPersonalImportRows);
export type ImportBatch = z.infer<typeof importInput>;

export const importPlanSchema = z.strictObject({
  batch: importInput,
  baseDigest: z.hash('sha256'),
  skipped: z.array(z.array(z.number().int().min(1).max(maxPersonalImportRows)).max(maxPersonalImportRows)).max(8),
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

function sameReference(left: ImportSource, right: ImportSource): boolean {
  return Boolean(
    left.reference &&
    left.reference.toLowerCase() === right.reference?.toLowerCase() &&
    (left.format === 'cfdi') === (right.format === 'cfdi'),
  );
}

export function importMatches(ledger: Ledger, accountId: string, row: ImportRow) {
  if (row.kind === 'transfer') {
    return [];
  }

  const account = ledger.accounts.find((item) => item.id === accountId);

  return ledger.movements.filter(({ movement, sources, category }) => {
    if (movement.accountId !== accountId) {
      return false;
    }

    if (row.source.format === 'cfdi') {
      return (
        row.currency === account?.currency &&
        movement.kind === row.kind &&
        movement.amountMinor === row.amountMinor &&
        (!row.category || !category || row.category === category)
      );
    }

    return (
      Boolean(sources?.some((source) => sameReference(source, row.source))) ||
      (movement.kind !== 'transfer' && movement.amountMinor === row.amountMinor && movement.date === row.date)
    );
  });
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

  const unresolved = batch.groups.flatMap(({ account, rows }, index) => {
    const needsAccount = !account || ('name' in account && !accountInput.safeParse(account).success);
    const needsRows = rows.flatMap((row, i) => {
      const incomplete =
        Boolean(row.cfdi) ||
        !row.kind ||
        row.kind === 'transfer' ||
        !row.date ||
        !row.currency ||
        !row.amountMinor ||
        !row.category;

      return row.needsReview || incomplete ? [i + 1] : [];
    });

    return needsAccount || needsRows.length ? [{ group: index + 1, account: needsAccount, rows: needsRows }] : [];
  });

  if (unresolved.length) {
    return { status: 'needs_review', unresolved } as const;
  }

  const groups = batch.groups.map((group) => stageImportGroup(ledger, group, newId));
  const unlinked = groups.flatMap((group, index) =>
    group.unlinked.length ? [{ group: index + 1, account: false, rows: group.unlinked }] : [],
  );

  if (unlinked.length) {
    return { status: 'needs_review', unresolved: unlinked } as const;
  }

  const skipped = groups.map(({ rows }) =>
    rows.flatMap(({ decision }, index) => (decision.action === 'skip' ? [index + 1] : [])),
  );

  return {
    status: 'prepared',
    plan: { batch, baseDigest, skipped, receiptOnly },
    ledger: reviewImport(ledger, batch, digest, groups),
  } as const;
}

function stageImportGroup(
  ledger: Ledger,
  group: ImportGroup,
  newId: () => string,
): ReviewedGroup & { unlinked: number[] } {
  const reference = group.account;
  const existing = reference && 'id' in reference ? reference : null;
  const account = existing ? null : accountInput.parse(reference);
  const accountId = existing?.id ?? newId();
  let staged = account ? addAccount(ledger, accountId, account) : ledger;
  const destination = ledgerAccount(staged, accountId);
  const rows = group.rows.map((row): ReviewedRow => {
    checkImportCurrency(row, destination.currency);
    const duplicate = importMatches(staged, accountId, row).length > 0;
    const invoice = row.source.format === 'cfdi';
    const reviewed: ReviewedRow = { id: newId(), row, decision: { action: duplicate || invoice ? 'skip' : 'post' } };

    if (reviewed.decision.action === 'post') {
      staged = applyImportRow(staged, destination, reviewed, row);
    }

    return reviewed;
  });
  const unlinked = group.rows.flatMap((row, index) =>
    row.source.format === 'cfdi' && !importMatches(staged, accountId, row).length ? [index + 1] : [],
  );

  return { accountId, account, rows, budgets: group.budgets, unlinked };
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

  for (const [index, reviewed] of ordered) {
    if (reviewed.decision.action !== 'skip') {
      next = applyImportRow(next, destination, reviewed, batch.rows[index]);
    }
  }

  return ledgerSchema.parse(applyImportBudgets(next, accountId, budgets));
}

function matchesMovement(actual: Ledger['movements'][number]['movement'], expected: z.infer<typeof movementInput>) {
  return (
    actual.accountId === expected.accountId &&
    actual.kind === expected.kind &&
    actual.amountMinor === expected.amountMinor
  );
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
  original: ImportRow,
): Ledger {
  let next = ledger;
  const { source } = original;

  if (!canPostImportMovement(row) || !canPostImportMovement(original) || row.kind === 'transfer') {
    throw new Error('import_decision_invalid');
  }

  checkImportCurrency(row, accountCurrency);

  const movement = movementInput.parse({
    kind: row.kind,
    accountId,
    amountMinor: row.amountMinor,
    date: row.date,
    note: row.note,
  });
  const existing = next.movements.find(
    (entry) => entry.movement.accountId === accountId && entry.sources?.some((other) => sameReference(other, source)),
  );

  if (existing && (decision.action !== 'link' || existing.id !== decision.targetId)) {
    throw new Error('duplicate_reference');
  }

  if (decision.action === 'post') {
    next = postMovement(next, id, movement);
  }

  const targetId = decision.action === 'link' ? decision.targetId : id;
  const target = next.movements.find((entry) => entry.id === targetId);

  if (!target || !matchesMovement(target.movement, movement)) {
    throw new Error('match_invalid');
  }

  return attachImportSource(next, target, row, decision, source);
}

export function attachImportSource(
  ledger: Ledger,
  target: Ledger['movements'][number],
  row: ImportRow,
  decision: Pick<ImportDecision, 'action'>,
  source: MovementImportSource,
): Ledger {
  const sources = target.sources ?? [];

  if (decision.action === 'link' && row.category && target.category && row.category !== target.category) {
    throw new Error('category_conflict');
  }

  const evidence = canonicalFinanceInput(source);
  const linked = sources.some((item) => canonicalFinanceInput(item) === evidence);

  if (!linked || (!target.category && row.category)) {
    const updated = {
      ...target,
      ...(row.category ? { category: row.category } : {}),
      sources: linked ? sources : [...sources, source],
    };

    return { ...ledger, movements: ledger.movements.map((entry) => (entry === target ? updated : entry)) };
  }

  return ledger;
}

export function applyImportBudgets(ledger: Ledger, accountId: string, budgets: ImportGroup['budgets']): Ledger {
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
