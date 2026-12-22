import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  importDigest,
  importInput,
  importMatches,
  reviewImport,
  reviewGroup,
  type ImportBatch,
  type ImportRow,
  type ReviewedGroup,
} from './imports';
import { addAccount, emptyLedger, ledgerSchema, postMovement } from './ledger';
import { categorySpending, summarize } from './ledger-queries';

function fixture() {
  const account = { name: 'Test account', currency: 'MXN' as const, openingMinor: '0' };
  const bank: ImportRow = {
    source: { format: 'csv', row: 2, reference: 'TEST-1' },
    kind: 'expense',
    currency: 'MXN',
    date: '2026-10-01',
    amountMinor: '851',
    note: 'Synthetic paper',
    category: 'Stationery',
    needsReview: false,
  };
  const invoice: ImportRow = {
    ...bank,
    source: { format: 'cfdi', reference: randomUUID() },
    cfdi: { type: 'standalone' },
    kind: null,
    needsReview: true,
  };
  const budgets = ['2026-11', '2026-12'].map((month) => ({
    month,
    category: 'Stationery',
    limitMinor: '900',
    basisMonths: ['2026-10'],
  }));
  const batch: ImportBatch = { requestId: randomUUID(), groups: [{ account, rows: [invoice, bank], budgets }] };
  const chargeId = randomUUID();
  const review: ReviewedGroup = {
    accountId: randomUUID(),
    account,
    budgets,
    rows: [
      { id: randomUUID(), row: { ...invoice, kind: 'expense' }, decision: { action: 'link', targetId: chargeId } },
      { id: chargeId, row: bank, decision: { action: 'post' } },
    ],
  };

  return { batch, review, bank };
}

describe('reviewed import plans', () => {
  it('imports both halves of a month as distinct budgets with historical evidence', async () => {
    const { batch, review } = fixture();
    const { month: _month, ...legacy } = review.budgets[0];
    const budgets = ['2026-11-01', '2026-11-16'].map((periodStart) => ({
      ...legacy,
      periodKind: 'biweekly' as const,
      periodStart,
    }));
    const updated = importInput.parse({ ...batch, groups: [{ ...batch.groups[0], budgets }] });
    const digest = await importDigest(updated);
    const saved = reviewImport(emptyLedger(), updated, digest, [{ ...review, budgets }]);

    expect(saved.budgets.map(({ periodStart }) => periodStart)).toEqual(['2026-11-01', '2026-11-16']);
    expect(saved.movements).toHaveLength(1);
  });

  it('links an earlier invoice to its charge, retains evidence and budgets against settled spending', async () => {
    const { batch, review, bank } = fixture();
    const before = emptyLedger();
    const digest = await importDigest(batch);
    const saved = reviewImport(before, batch, digest, [review]);

    expect(before.movements).toHaveLength(0);
    expect(saved.accounts).toHaveLength(1);
    expect(saved.movements).toHaveLength(1);
    expect(saved.movements[0].sources).toEqual([bank.source, batch.groups[0].rows[0].source]);
    expect(saved.budgets).toHaveLength(2);
    expect(categorySpending(saved, review.accountId, 'Stationery', ['2026-10'])).toBe('851');
    expect(summarize(saved, '2026-10').totals[0].expenseMinor).toBe('851');
    const reopened = ledgerSchema.parse(JSON.parse(JSON.stringify(saved)));

    expect(reviewImport(reopened, batch, digest, [review])).toBe(reopened);
    expect(() => reviewImport(reopened, batch, '1'.repeat(64), [review])).toThrow('import_conflict');
    expect(importMatches(reopened, review.accountId, bank)).toHaveLength(1);
    expect(reviewImport(reopened, { ...batch, requestId: randomUUID() }, digest, [review])).toBe(reopened);
    // A different batch which overlaps a settled reference still needs reconciliation.
    const partial = { ...batch, requestId: randomUUID(), groups: [{ ...batch.groups[0], rows: [bank], budgets: [] }] };
    const partialDigest = await importDigest(partial);

    expect(() =>
      reviewImport(reopened, partial, partialDigest, [
        { ...review, rows: [review.rows[1]], budgets: [], account: null },
      ]),
    ).toThrow('duplicate_reference');
  });

  it('offers a compatible saved charge for an invoice issued on another date', () => {
    const { review, bank } = fixture();
    const accountId = review.accountId;
    const chargeId = review.rows[1].id;
    const charge = {
      accountId,
      kind: 'expense' as const,
      date: bank.date!,
      amountMinor: bank.amountMinor!,
      note: bank.note,
    };
    const ledger = postMovement(addAccount(emptyLedger(), accountId, review.account!), chargeId, charge);
    const withRefund = postMovement(ledger, randomUUID(), { ...charge, kind: 'income' });
    const invoice = { ...review.rows[0].row, date: '2026-09-30' };

    expect(importMatches(withRefund, accountId, invoice).map(({ id }) => id)).toEqual([chargeId]);
    expect(importMatches(withRefund, accountId, { ...invoice, kind: null })).toEqual([]);
    expect(importMatches(withRefund, accountId, { ...invoice, currency: 'USD' })).toEqual([]);
    expect(importMatches(withRefund, accountId, { ...invoice, amountMinor: '300' })).toEqual([]);
    const linked = reviewGroup(
      withRefund,
      { account: { id: accountId }, rows: [invoice], budgets: [] },
      {
        ...review,
        account: null,
        rows: [{ ...review.rows[0], row: invoice }],
        budgets: [],
      },
    );

    expect(linked.movements).toHaveLength(2);
    expect(linked.movements[0]).toMatchObject({ movement: charge, sources: [invoice.source] });
    expect(withRefund.movements[0].sources).toBeUndefined();
  });

  it('rejects unknown currency, missing values, unmatched evidence and unsupported budget lines atomically', async () => {
    const { batch, review } = fixture();
    const ledger = emptyLedger();
    const digest = await importDigest(batch);

    for (const row of [
      { currency: null },
      { currency: 'EUR' as const },
      { amountMinor: null },
      { date: '2026-02-30' },
    ]) {
      const rows = review.rows.map((item) => ({ ...item, row: { ...item.row, ...row } }));

      expect(() => reviewImport(ledger, batch, digest, [{ ...review, rows }])).toThrow();
    }
    expect(() =>
      reviewImport(ledger, batch, digest, [{ ...review, budgets: [{ ...review.budgets[0], category: 'Unobserved' }] }]),
    ).toThrow();
    expect(() =>
      reviewImport(ledger, batch, digest, [
        {
          ...review,
          rows: [{ ...review.rows[0], decision: { action: 'link', targetId: randomUUID() } }, review.rows[1]],
        },
      ]),
    ).toThrow();
    expect(ledger).toEqual(emptyLedger());
  });

  it('requires bounded structured payloads and reads existing version-one vaults', () => {
    const { batch, bank } = fixture();

    expect(ledgerSchema.parse({ version: 1, accounts: [], movements: [] })).toEqual({ ...emptyLedger(), version: 1 });
    for (const field of ['path', 'url', 'file', 'apiKey', 'ownerId', 'approved']) {
      expect(importInput.safeParse({ ...batch, [field]: 'synthetic' }).success).toBe(false);
      expect(
        importInput.safeParse({
          ...batch,
          groups: [{ ...batch.groups[0], rows: [{ ...bank, source: { ...bank.source, [field]: 'synthetic' } }] }],
        }).success,
      ).toBe(false);
    }
    const group = { ...batch.groups[0], rows: Array.from({ length: 2000 }, () => bank) };

    expect(importInput.safeParse({ ...batch, groups: [group] }).success).toBe(true);
    expect(importInput.safeParse({ ...batch, groups: [group, batch.groups[0]] }).success).toBe(false);
    expect(importInput.safeParse({ ...batch, groups: [{ ...group, rows: [...group.rows, bank] }] }).success).toBe(
      false,
    );
  });

  it('reviews multiple accounts as one unit and permits transaction-only imports', async () => {
    const { batch, review } = fixture();
    const second = fixture();

    batch.groups.push({ ...second.batch.groups[0], budgets: [] });
    const digest = await importDigest(batch);
    const saved = reviewImport(emptyLedger(), batch, digest, [review, { ...second.review, budgets: [] }]);

    expect(saved.accounts).toHaveLength(2);
    expect(saved.movements).toHaveLength(2);
    expect(saved.budgets).toHaveLength(2);
  });
});
