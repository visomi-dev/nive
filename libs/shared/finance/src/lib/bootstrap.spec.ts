import { describe, expect, it } from 'vitest';

import { applyBootstrap, bootstrapDigest, bootstrapListing, bootstrapPlanSchema, bootstrapSummary } from './bootstrap';
import { emptyLedger } from './ledger';

const input = {
  accounts: [{ name: 'Synthetic checking', currency: 'MXN', openingMinor: '1000' }],
  transactions: [{ account: 'Synthetic checking', kind: 'expense', date: '2026-10-01', amountMinor: '12', note: '' }],
  budgets: [
    { account: 'Synthetic checking', month: '2026-10', category: 'Books', limitMinor: '50', basisMonths: ['2026-09'] },
  ],
};

const newId = () => crypto.randomUUID();

describe('bootstrap plan', () => {
  it('validates the full ledger inputs and summarizes each section', () => {
    const plan = bootstrapPlanSchema.parse(input);

    expect(bootstrapSummary(plan)).toBe('1 account, 1 transaction, 1 budget');
    expect(bootstrapListing(plan)).toEqual([
      'Accounts',
      expect.stringContaining('1000'),
      'Transactions',
      expect.stringContaining('2026-10-01'),
      'Budgets',
      expect.stringContaining('Books'),
    ]);
    expect(bootstrapPlanSchema.safeParse({ ...input, approved: true }).success).toBe(false);
    expect(bootstrapPlanSchema.safeParse({ ...input, accounts: [...input.accounts, ...input.accounts] }).success).toBe(
      false,
    );
    expect(
      bootstrapPlanSchema.safeParse({ ...input, transactions: [{ ...input.transactions[0], account: 'unknown' }] })
        .success,
    ).toBe(false);
    expect(
      bootstrapPlanSchema.safeParse({
        ...input,
        transactions: [{ ...input.transactions[0], kind: 'transfer', destination: input.accounts[0].name }],
      }).success,
    ).toBe(false);
  });

  it('deduplicates the approved plan digest and refuses changed or nonempty ledgers', async () => {
    const plan = bootstrapPlanSchema.parse(input);
    const reordered = bootstrapPlanSchema.parse({
      budgets: input.budgets,
      transactions: input.transactions,
      accounts: [{ openingMinor: '1000', currency: 'MXN', name: 'Synthetic checking' }],
    });
    const digest = await bootstrapDigest(plan);

    const reorderedDigest = await bootstrapDigest(reordered);

    expect(reorderedDigest).toBe(digest);
    const applied = await applyBootstrap(emptyLedger(), plan, digest, newId);

    expect(applied.bootstrapDigest).toBe(digest);
    expect(applied.movements[0].movement.accountId).toBe(applied.accounts[0].id);
    expect(applied.budgets[0].accountId).toBe(applied.accounts[0].id);

    await expect(applyBootstrap(applied, plan, digest, newId)).resolves.toBe(applied);

    const changed = { ...plan, budgets: [] };

    await expect(applyBootstrap(emptyLedger(), changed, digest, newId)).rejects.toThrow('plan_changed');

    const changedDigest = await bootstrapDigest(changed);

    await expect(applyBootstrap(applied, changed, changedDigest, newId)).rejects.toThrow('ledger_not_empty');
  });

  it('loads explicit period budgets and rejects conflicting kinds for one category', async () => {
    const weekly = {
      account: input.accounts[0].name,
      periodKind: 'weekly',
      periodStart: '2026-10-05',
      category: 'Books',
      limitMinor: '500',
      basisMonths: [],
    };
    const plan = bootstrapPlanSchema.parse({ ...input, budgets: [weekly] });
    const digest = await bootstrapDigest(plan);
    const ledger = await applyBootstrap(emptyLedger(), plan, digest, newId);

    expect(ledger.budgets).toMatchObject([{ periodKind: 'weekly', periodStart: '2026-10-05', limitMinor: '500' }]);
    expect(bootstrapPlanSchema.safeParse({ ...input, budgets: [...input.budgets, weekly] }).success).toBe(false);
    expect(
      bootstrapPlanSchema.safeParse({ ...input, budgets: [{ ...weekly, periodStart: '2026-10-06' }] }).success,
    ).toBe(false);
  });
});
