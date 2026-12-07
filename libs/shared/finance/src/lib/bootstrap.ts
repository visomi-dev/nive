import { z } from 'zod';

import { budgetChainKey, budgetLinePeriod, validBudgetPeriod, type BudgetPeriodKind } from './budget-period';
import { reviewLine, sha256 } from './digest';
import {
  accountInput,
  budgetLine,
  ledgerLabel,
  ledgerSchema,
  movementInput,
  positiveMinor,
  type Ledger,
} from './ledger';

const fields = {
  account: ledgerLabel,
  amountMinor: positiveMinor,
  date: z.iso.date(),
  note: z.string().trim().max(140),
  category: ledgerLabel.optional(),
};
const transaction = z.discriminatedUnion('kind', [
  z.strictObject({ ...fields, kind: z.enum(['income', 'expense']) }),
  z.strictObject({ ...fields, kind: z.literal('transfer'), destination: ledgerLabel }),
]);
const budget = budgetLine.safeExtend({ account: ledgerLabel });

export const bootstrapPlanSchema = z
  .strictObject({
    accounts: z.array(accountInput).min(1).max(100),
    transactions: z.array(transaction).max(1000),
    budgets: z.array(budget).max(1200),
  })
  .superRefine(({ accounts, transactions, budgets }, context) => {
    const currencies = new Map(accounts.map(({ name, currency }) => [name, currency]));

    if (currencies.size !== accounts.length) {
      context.addIssue({ code: 'custom', path: ['accounts'], message: 'Account names must be unique.' });
    }

    for (const [index, entry] of transactions.entries()) {
      const currency = currencies.get(entry.account);
      const invalidTransfer =
        entry.kind === 'transfer' &&
        (entry.destination === entry.account || currencies.get(entry.destination) !== currency);

      if (!currency || invalidTransfer) {
        context.addIssue({ code: 'custom', path: ['transactions', index], message: 'Invalid account or transfer.' });
      }
    }

    const budgetKeys = new Set<string>();
    const kinds = new Map<string, BudgetPeriodKind>();

    for (const [index, entry] of budgets.entries()) {
      if (!validBudgetPeriod(entry)) {
        continue;
      }

      const chain = budgetChainKey(entry.account, entry.category);
      const { kind, start } = budgetLinePeriod(entry);
      const key = JSON.stringify([chain, start]);

      if (!currencies.has(entry.account) || budgetKeys.has(key) || (kinds.has(chain) && kinds.get(chain) !== kind)) {
        context.addIssue({
          code: 'custom',
          path: ['budgets', index],
          message: 'Invalid account or conflicting budget.',
        });
      }

      budgetKeys.add(key);
      kinds.set(chain, kind);
    }
  });

export type BootstrapPlan = z.infer<typeof bootstrapPlanSchema>;

export function serializeBootstrap(plan: BootstrapPlan): string {
  return JSON.stringify(bootstrapPlanSchema.parse(plan));
}

export function bootstrapDigest(plan: BootstrapPlan): Promise<string> {
  return sha256(serializeBootstrap(plan));
}

const count = (size: number, singular: string) => `${size} ${singular}${size === 1 ? '' : 's'}`;

export function bootstrapSummary({ accounts, transactions, budgets }: BootstrapPlan) {
  return [
    count(accounts.length, 'account'),
    count(transactions.length, 'transaction'),
    count(budgets.length, 'budget'),
  ].join(', ');
}

export function bootstrapListing(plan: BootstrapPlan): string[] {
  return [
    'Accounts',
    ...plan.accounts.map(reviewLine),
    'Transactions',
    ...plan.transactions.map(reviewLine),
    'Budgets',
    ...plan.budgets.map(reviewLine),
  ];
}

export async function applyBootstrap(
  ledger: Ledger,
  input: BootstrapPlan,
  approvedDigest: string,
  newId: () => string,
): Promise<Ledger> {
  const plan = bootstrapPlanSchema.parse(input);
  const digest = await bootstrapDigest(plan);

  if (digest !== approvedDigest) {
    throw new Error('plan_changed');
  }

  if (ledger.bootstrapDigest === digest) {
    return ledger;
  }

  if (ledger.accounts.length || ledger.movements.length || ledger.budgets.length || ledger.imports.length) {
    throw new Error('ledger_not_empty');
  }

  const accounts = plan.accounts.map((account) => ({ ...account, id: newId() }));
  const ids = new Map(accounts.map(({ name, id }) => [name, id]));
  const movements = plan.transactions.map((entry) => {
    const common = {
      accountId: ids.get(entry.account),
      amountMinor: entry.amountMinor,
      date: entry.date,
      note: entry.note,
    };
    const movement = movementInput.parse(
      entry.kind === 'transfer'
        ? { ...common, kind: entry.kind, destinationId: ids.get(entry.destination) }
        : { ...common, kind: entry.kind },
    );

    return { id: newId(), movement, category: entry.category };
  });
  const budgets = plan.budgets.map(({ account, ...entry }) => ({ ...entry, accountId: ids.get(account) }));

  return ledgerSchema.parse({ ...ledger, accounts, movements, budgets, bootstrapDigest: digest });
}
