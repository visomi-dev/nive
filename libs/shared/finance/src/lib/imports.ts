import { z } from 'zod';

import { maxPersonalImportRows } from './import-limits';
import { budgetLinePeriod } from './budget-period';
import { cfdiEvidence } from './cfdi-evidence';
import { categorizedExpenseItems, expenseItemsFit } from './expense-items';
import { canonicalFinanceInput, sha256 } from './digest';
import {
  accountInput,
  budgetLine,
  currency,
  importSource,
  periodBudget,
  setBudget,
  positiveMinor,
  transferImportSide,
  type ImportSource,
  type Ledger,
  type MovementImportSource,
} from './ledger';
import { merchantIssuer as merchantIssuerSchema } from './merchants';
import { categoryMovements } from './ledger-queries';

export const importRow = z
  .strictObject({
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
    merchantIssuer: merchantIssuerSchema.optional(),
    transfer: z.strictObject({ side: transferImportSide, counterpartyAccountId: z.uuid() }).optional(),
    items: categorizedExpenseItems.optional(),
    itemizationIssue: z.enum(['too_many_items', 'invalid_items', 'items_total']).optional(),
  })
  .refine(({ merchantIssuer, source, kind }) => !merchantIssuer || (source.format === 'cfdi' && kind === 'expense'))
  .refine(
    ({ items, kind, amountMinor }) =>
      items === undefined || (kind === 'expense' && amountMinor !== null && expenseItemsFit({ items, amountMinor })),
    { path: ['items'], message: 'Enter expense items that fit the total.' },
  );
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
    paymentsInCurrentBalance: z.boolean().optional(),
    groups: z.array(importGroup).min(1).max(8),
  })
  .refine((batch) => batch.groups.reduce((sum, group) => sum + group.rows.length, 0) <= maxPersonalImportRows);
export type ImportBatch = z.infer<typeof importInput>;

export function importDigest(batch: ImportBatch): Promise<string> {
  return sha256(
    JSON.stringify(
      importInput.parse(batch).groups.map(({ account, rows, budgets }) => ({
        account,
        rows: rows.map(({ merchantIssuer: _merchantIssuer, ...row }) => row),
        budgets,
      })),
    ),
  );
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

export function attachImportSource(
  ledger: Ledger,
  target: Ledger['movements'][number],
  row: ImportRow,
  decision: { action: 'post' | 'skip' | 'link' },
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
