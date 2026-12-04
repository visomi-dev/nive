import { z } from 'zod';

import { sha256 } from './digest';
import { inboxEnrollment } from './runtime-inbox';

export const personalLedgerObjectId = '8d1d93a7-0c32-4cea-9e21-729ba9e87cc1';

// Nive v6 represents money as canonical signed minor-unit strings.
export const currency = z.enum(['MXN', 'USD', 'EUR', 'JPY', 'KWD']);
export type Currency = z.infer<typeof currency>;
const precision: Record<Currency, number> = { MXN: 2, USD: 2, EUR: 2, JPY: 0, KWD: 3 };
const signedMinor = z.string().regex(/^(0|-?[1-9][0-9]{0,17})$/);

export const positiveMinor = z.string().regex(/^[1-9][0-9]{0,17}$/);
export const ledgerLabel = z.string().trim().min(1).max(80);
const note = z.string().trim().max(140);

export const period = z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/);

const accountSchema = z.strictObject({
  id: z.uuid(),
  name: ledgerLabel,
  currency,
  openingMinor: signedMinor,
});

export const accountInput = accountSchema.omit({ id: true });

const movementFields = {
  accountId: z.uuid(),
  amountMinor: positiveMinor,
  date: z.iso.date(),
  note,
};

export const movementInput = z.discriminatedUnion('kind', [
  z.strictObject({ ...movementFields, kind: z.enum(['income', 'expense']) }),
  z.strictObject({ ...movementFields, kind: z.literal('transfer'), destinationId: z.uuid() }),
]);
export type MovementInput = z.infer<typeof movementInput>;

// Only structured locators and transaction references survive approval.
export const importSource = z.strictObject({
  format: z.enum(['csv', 'xlsx', 'pdf', 'cfdi']),
  document: z.number().int().min(1).max(50).optional(),
  row: z.number().int().min(1).max(1048576).optional(),
  sheet: z
    .string()
    .trim()
    .min(1)
    .max(31)
    .regex(/^[\p{L}\p{N} _.-]+$/u)
    .optional(),
  page: z.number().int().min(1).max(10000).optional(),
  reference: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/)
    .optional(),
});
export type ImportSource = z.infer<typeof importSource>;
const movementRecord = z.strictObject({
  id: z.uuid(),
  movement: movementInput,
  proposalDigest: z.hash('sha256').optional(),
  category: ledgerLabel.optional(),
  sources: z.array(importSource).max(32).optional(),
});

export const budgetLine = z.strictObject({
  month: period,
  category: ledgerLabel,
  limitMinor: positiveMinor,
  basisMonths: z.array(period).min(1).max(12),
});
export const periodBudget = budgetLine.extend({ accountId: z.uuid() });

export const ledgerSchema = z.strictObject({
  version: z.literal(1),
  bootstrapDigest: z.hash('sha256').optional(),
  runtimeInbox: inboxEnrollment.optional(),
  accounts: z.array(accountSchema).max(100),
  movements: z.array(movementRecord).max(1000),
  budgets: z.array(periodBudget).max(1200).default([]),
  imports: z
    .array(z.strictObject({ id: z.uuid(), digest: z.hash('sha256') }))
    .max(1000)
    .default([]),
});
export type Ledger = z.infer<typeof ledgerSchema>;
export const emptyLedger = (): Ledger => ledgerSchema.parse({ version: 1, accounts: [], movements: [] });

export function parseMoney(decimal: string, code: Currency): string {
  const digits = precision[code];

  if (!/^-?(0|[1-9][0-9]{0,17})(\.[0-9]{1,3})?$/.test(decimal)) {
    throw new Error('amount_invalid');
  }

  const negative = decimal.startsWith('-');
  const [whole, fraction = ''] = (negative ? decimal.slice(1) : decimal).split('.');

  if (fraction.length > digits) {
    throw new Error('amount_invalid');
  }

  const value = BigInt(whole) * BigInt(`1${'0'.repeat(digits)}`) + BigInt(fraction.padEnd(digits, '0') || '0');

  return signedMinor.parse((negative ? -value : value).toString());
}

export function formatMoney(amount: string, code: Currency): string {
  const digits = precision[code];
  const factor = BigInt(`1${'0'.repeat(digits)}`);
  const value = BigInt(amount);
  const absolute = value < BigInt(0) ? -value : value;
  const fraction = digits ? `.${(absolute % factor).toString().padStart(digits, '0')}` : '';

  return (value < BigInt(0) ? '-' : '') + (absolute / factor).toString() + fraction;
}

export function addAccount(ledger: Ledger, id: string, input: z.infer<typeof accountInput>): Ledger {
  if (ledger.accounts.some((account) => account.id === id)) {
    throw new Error('account_duplicate');
  }

  return ledgerSchema.parse({ ...ledger, accounts: [...ledger.accounts, accountSchema.parse({ ...input, id })] });
}

export function validateMovement(ledger: Ledger, input: MovementInput): MovementInput {
  const movement = movementInput.parse(input);
  const source = ledger.accounts.find((account) => account.id === movement.accountId);

  if (!source) {
    throw new Error('account_missing');
  }

  if (movement.kind === 'transfer') {
    const destination = ledger.accounts.find((account) => account.id === movement.destinationId);

    if (!destination || source.id === destination.id || source.currency !== destination.currency) {
      throw new Error('transfer_invalid');
    }
  }

  return movement;
}

export function sameMovement(left: MovementInput, right: MovementInput): boolean {
  return JSON.stringify(movementInput.parse(left)) === JSON.stringify(movementInput.parse(right));
}

export function movementDigest(input: MovementInput): Promise<string> {
  return sha256(JSON.stringify(movementInput.parse(input)));
}

export function postMovement(ledger: Ledger, id: string, input: MovementInput, proposalDigest?: string): Ledger {
  const movement = validateMovement(ledger, input);
  const existing = ledger.movements.find((record) => record.id === id);

  if (existing) {
    if (!sameMovement(existing.movement, movement) || (proposalDigest && existing.proposalDigest !== proposalDigest)) {
      throw new Error('movement_conflict');
    }

    return ledger;
  }

  return ledgerSchema.parse({
    ...ledger,
    movements: [
      ...ledger.movements,
      movementRecord.parse({ id, movement, ...(proposalDigest ? { proposalDigest } : {}) }),
    ],
  });
}

const total = z.string().regex(/^(0|-?[1-9][0-9]{0,22})$/);

export const summarySchema = z.strictObject({
  month: period,
  accounts: z.array(z.strictObject({ id: z.uuid(), name: ledgerLabel, currency, balanceMinor: total })).max(100),
  totals: z.array(z.strictObject({ currency, incomeMinor: total, expenseMinor: total })).max(5),
});

export function summarize(ledger: Ledger, month: string): z.infer<typeof summarySchema> {
  const amounts = new Map(ledger.accounts.map((account) => [account.id, BigInt(account.openingMinor)]));
  const totals = new Map<Currency, { income: bigint; expense: bigint }>(
    ledger.accounts.map((account) => [account.currency, { income: BigInt(0), expense: BigInt(0) }]),
  );
  const currencies = new Map(ledger.accounts.map((account) => [account.id, account.currency]));

  for (const { movement } of ledger.movements) {
    const amount = BigInt(movement.amountMinor);
    const source = amounts.get(movement.accountId);
    const code = currencies.get(movement.accountId);

    if (source === undefined || code === undefined) {
      throw new Error('account_missing');
    }

    amounts.set(movement.accountId, source + (movement.kind === 'income' ? amount : -amount));

    if (movement.kind === 'transfer') {
      const destination = amounts.get(movement.destinationId);

      if (destination === undefined || code !== currencies.get(movement.destinationId)) {
        throw new Error('transfer_invalid');
      }

      amounts.set(movement.destinationId, destination + amount);
    } else if (movement.date.startsWith(`${month}-`)) {
      totals.get(code)![movement.kind] += amount;
    }
  }

  return summarySchema.parse({
    month,
    accounts: ledger.accounts.map(({ id, name, currency: code }) => ({
      id,
      name,
      currency: code,
      balanceMinor: amounts.get(id)!.toString(),
    })),
    totals: [...totals].map(([code, { income, expense }]) => ({
      currency: code,
      incomeMinor: income.toString(),
      expenseMinor: expense.toString(),
    })),
  });
}

export function categoryMovements(ledger: Ledger, accountId: string, category: string, months: readonly string[]) {
  return ledger.movements.filter(
    (entry) =>
      entry.category === category &&
      entry.movement.accountId === accountId &&
      entry.movement.kind === 'expense' &&
      months.includes(entry.movement.date.slice(0, 7)),
  );
}

export function categorySpending(
  ledger: Ledger,
  accountId: string,
  category: string,
  months: readonly string[],
): string {
  return categoryMovements(ledger, accountId, category, months)
    .reduce((sum, entry) => sum + BigInt(entry.movement.amountMinor), BigInt(0))
    .toString();
}
