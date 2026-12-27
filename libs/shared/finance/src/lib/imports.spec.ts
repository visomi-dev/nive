import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { importInput, importMatches, type ImportBatch, type ImportRow } from './imports';
import {
  classifyImportReconciliation,
  validateImportReconciliation,
  type ImportReconciliationDecision,
} from './import-reconciliation';
import { applyImportReconciliation } from './import-reconciliation-apply';
import { addAccount, emptyLedger, ledgerSchema, postMovement, type Ledger } from './ledger';
import { categorySpending, summarize } from './ledger-queries';

type ReviewedGroup = {
  accountId: string;
  account: { name: string; currency: 'MXN'; openingMinor: string } | null;
  budgets: ImportBatch['groups'][number]['budgets'];
  rows: { id: string; row: ImportRow; decision: ImportReconciliationDecision }[];
};

async function applyReviewed(ledger: Ledger, input: ImportBatch, groups: ReviewedGroup[]) {
  const batch = importInput.parse(input);
  const options = groups.flatMap(({ rows }, group) =>
    rows.map(({ id }, row) => ({ position: { group: group + 1, row: row + 1 }, movementId: id })),
  );
  const draft = await classifyImportReconciliation(ledger, batch, options);
  const rows = draft.rows.map((row) => ({
    ...row,
    decision: row.recordedOutcome ? undefined : groups[row.position.group - 1].rows[row.position.row - 1].decision,
  }));
  const plan = await validateImportReconciliation(ledger, { ...draft, rows });

  return applyImportReconciliation(
    ledger,
    plan,
    groups.map(({ accountId }) => accountId),
  );
}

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
    kind: 'expense',
    needsReview: false,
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
    const saved = await applyReviewed(emptyLedger(), updated, [{ ...review, budgets }]);

    expect(saved.budgets.map(({ periodStart }) => periodStart)).toEqual(['2026-11-01', '2026-11-16']);
    expect(saved.movements).toHaveLength(1);
  });

  it('links an earlier invoice to its charge, retains evidence and budgets against settled spending', async () => {
    const { batch, review, bank } = fixture();
    const before = emptyLedger();
    const saved = await applyReviewed(before, batch, [review]);

    expect(before.movements).toHaveLength(0);
    expect(saved.accounts).toHaveLength(1);
    expect(saved.movements).toHaveLength(1);
    expect(saved.movements[0].sources).toEqual([bank.source, batch.groups[0].rows[0].source]);
    expect(saved.budgets).toHaveLength(2);
    expect(categorySpending(saved, review.accountId, 'Stationery', ['2026-10'])).toBe('851');
    expect(summarize(saved, '2026-10').totals[0].expenseMinor).toBe('851');
    const reopened = ledgerSchema.parse(JSON.parse(JSON.stringify(saved)));

    await expect(applyReviewed(reopened, batch, [review])).rejects.toThrow('import_account_already_created');

    expect(importMatches(reopened, review.accountId, bank)).toHaveLength(1);
    // A different batch which overlaps a settled reference still needs reconciliation.
    const partial = {
      ...batch,
      requestId: randomUUID(),
      groups: [{ account: { id: review.accountId }, rows: [bank], budgets: [] }],
    };

    await expect(
      applyReviewed(reopened, partial, [
        { ...review, rows: [{ ...review.rows[1], id: randomUUID() }], budgets: [], account: null },
      ]),
    ).rejects.toThrow('import_decision_invalid');
  });

  it('offers a compatible saved charge for an invoice issued on another date', async () => {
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
    const linked = await applyReviewed(
      withRefund,
      { requestId: randomUUID(), groups: [{ account: { id: accountId }, rows: [invoice], budgets: [] }] },
      [
        {
          ...review,
          account: null,
          rows: [{ ...review.rows[0], row: invoice }],
          budgets: [],
        },
      ],
    );

    expect(linked.movements).toHaveLength(2);
    expect(linked.movements[0]).toMatchObject({ movement: charge, sources: [invoice.source] });
    expect(withRefund.movements[0].sources).toBeUndefined();
  });

  it('rejects unknown currency, missing values, unmatched evidence and unsupported budget lines atomically', async () => {
    const { batch, review } = fixture();
    const ledger = emptyLedger();

    for (const row of [
      { currency: null },
      { currency: 'EUR' as const },
      { amountMinor: null },
      { date: '2026-02-30' },
    ]) {
      const rows = batch.groups[0].rows.map((item) => ({ ...item, ...row }));

      await expect(
        applyReviewed(ledger, { ...batch, groups: [{ ...batch.groups[0], rows }] }, [review]),
      ).rejects.toThrow();
    }
    const budgets = [{ ...review.budgets[0], category: 'Unobserved' }];

    await expect(
      applyReviewed(ledger, { ...batch, groups: [{ ...batch.groups[0], budgets }] }, [review]),
    ).rejects.toThrow();

    await expect(
      applyReviewed(ledger, batch, [
        {
          ...review,
          rows: [{ ...review.rows[0], decision: { action: 'link', targetId: randomUUID() } }, review.rows[1]],
        },
      ]),
    ).rejects.toThrow();

    expect(ledger).toEqual(emptyLedger());
  });

  it('requires bounded structured payloads and rejects retired ledger payloads', () => {
    const { batch, bank } = fixture();

    expect(ledgerSchema.safeParse({ version: 1, accounts: [], movements: [] }).success).toBe(false);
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
    const saved = await applyReviewed(emptyLedger(), batch, [review, { ...second.review, budgets: [] }]);

    expect(saved.accounts).toHaveLength(2);
    expect(saved.movements).toHaveLength(2);
    expect(saved.budgets).toHaveLength(2);
  });
});
