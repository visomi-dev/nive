import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  importDigest,
  importInput,
  importMatches,
  reviewImport,
  reviewGroup,
  stageVaultImport,
  type ImportBatch,
  type ImportRow,
  type ReviewedGroup,
} from './imports';
import {
  addAccount,
  categorizeMovement,
  categorySpending,
  editMovement,
  emptyLedger,
  ledgerSchema,
  postMovement,
  summarize,
  voidMovement,
} from './ledger';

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
    const partial: ImportBatch = {
      ...batch,
      requestId: randomUUID(),
      groups: [{ account: { id: review.accountId }, rows: [bank], budgets: [] }],
    };
    const partialDigest = await importDigest(partial);

    expect(() =>
      reviewImport(reopened, partial, partialDigest, [
        { ...review, rows: [review.rows[1]], budgets: [], account: null },
      ]),
    ).toThrow('duplicate_reference');

    await expect(stageVaultImport(reopened, partial, randomUUID)).resolves.toMatchObject({
      status: 'prepared',
      plan: { skipped: [[1]] },
      ledger: { movements: reopened.movements },
    });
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
    expect(importMatches(withRefund, accountId, { ...invoice, date: null })).toEqual([]);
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
    expect(linked.movements[0].revisions).toMatchObject([{ revision: 0, movement: charge }]);
    expect(withRefund.movements[0].sources).toBeUndefined();

    const voided = voidMovement(withRefund, chargeId);

    expect(importMatches(voided, accountId, invoice)).toEqual([]);
    expect(() =>
      reviewGroup(
        voided,
        { account: { id: accountId }, rows: [invoice], budgets: [] },
        {
          ...review,
          account: null,
          rows: [{ ...review.rows[0], row: invoice }],
          budgets: [],
        },
      ),
    ).toThrow('match_invalid');
  });

  it('requires the bank date for saved and in-batch links, including a row with the same reference', () => {
    const { bank, review } = fixture();
    const { accountId } = review;
    const charge = review.rows[1];
    const ledger = addAccount(emptyLedger(), accountId, review.account!);
    const saved = reviewGroup(
      ledger,
      { account: { id: accountId }, rows: [bank], budgets: [] },
      { ...review, account: null, rows: [charge], budgets: [] },
    );
    const later = { ...bank, date: '2026-10-02' };
    const link = { ...review.rows[0], row: later };

    expect(importMatches(saved, accountId, later)).toEqual([]);
    expect(() =>
      reviewGroup(
        saved,
        { account: { id: accountId }, rows: [later], budgets: [] },
        { ...review, account: null, rows: [link], budgets: [] },
      ),
    ).toThrow('match_invalid');
    expect(() =>
      reviewGroup(
        ledger,
        { account: { id: accountId }, rows: [bank, later], budgets: [] },
        { ...review, account: null, rows: [charge, link], budgets: [] },
      ),
    ).toThrow('match_invalid');
  });

  it('keeps same-day refunds and distinct references while skipping a repeated bank reference', async () => {
    const { bank, review, batch } = fixture();
    const refund = { ...bank, kind: 'income' as const, source: { ...bank.source, reference: 'REFUND' } };
    const second = { ...bank, source: { ...bank.source, reference: 'TEST-2' } };
    const rows = [bank, refund, second, { ...bank, source: { ...bank.source, row: 5 } }];
    const request = { ...batch, groups: [{ account: review.account, rows, budgets: [] }] };
    const staged = await stageVaultImport(emptyLedger(), request, randomUUID);

    expect(staged.status).toBe('prepared');

    if (staged.status !== 'prepared') {
      throw new Error('Synthetic import was not prepared');
    }

    expect(staged.plan.skipped).toEqual([[4]]);
    expect(summarize(staged.ledger, '2026-10').totals).toEqual([
      { currency: 'MXN', incomeMinor: '851', expenseMinor: '1702' },
    ]);
  });

  it('distinguishes unreferenced refunds and ignores voids when matching unrelated rows', async () => {
    const { bank, review, batch } = fixture();
    const account = { id: review.accountId };
    const ledger = addAccount(emptyLedger(), account.id, review.account!);
    const before = postMovement(
      ledger,
      review.rows[1].id,
      {
        accountId: account.id,
        kind: 'expense',
        amountMinor: bank.amountMinor!,
        date: bank.date!,
        note: bank.note,
      },
      bank.category!,
    );
    const row = { ...bank, source: { format: 'csv' as const, row: 2 } };
    const refund = { ...row, kind: 'income' as const };

    expect(importMatches(before, account.id, refund)).toEqual([]);
    expect(importMatches(voidMovement(before, review.rows[1].id), account.id, row)).toEqual([]);
    const corrected = categorizeMovement(before, review.rows[1].id, 'Synthetic corrected category');
    const staged = await stageVaultImport(
      corrected,
      { ...batch, groups: [{ account, rows: [row, refund], budgets: [] }] },
      randomUUID,
    );

    expect(staged).toEqual({ status: 'needs_review', unresolved: [{ group: 1, account: false, rows: [1] }] });
  });

  it('reviews an overlapping unreferenced charge after a note edit and recognizes an exact replay', async () => {
    const { bank, review, batch } = fixture();
    const account = { id: review.accountId };
    const ledger = addAccount(emptyLedger(), account.id, review.account!);
    const row = { ...bank, source: { format: 'csv' as const, row: 2 } };
    const original = { ...batch, groups: [{ account, rows: [row], budgets: [] }] };
    const staged = await stageVaultImport(ledger, original, randomUUID);

    if (staged.status !== 'prepared') {
      throw new Error('Synthetic import was not prepared');
    }

    const movementId = staged.ledger.movements[0].id;
    const edited = editMovement(staged.ledger, movementId, { note: 'Edited in the vault' });
    const overlap = { ...row, source: { ...row.source, row: 7 }, note: 'Later statement description' };
    const request = { requestId: randomUUID(), groups: [{ account, rows: [overlap], budgets: [] }] };

    expect(importMatches(edited, account.id, overlap).map(({ id }) => id)).toEqual([movementId]);

    await expect(stageVaultImport(edited, request, randomUUID)).resolves.toEqual({
      status: 'needs_review',
      unresolved: [{ group: 1, account: false, rows: [1] }],
    });

    await expect(
      stageVaultImport(ledger, { ...request, groups: [{ account, rows: [row, overlap], budgets: [] }] }, randomUUID),
    ).resolves.toEqual({ status: 'needs_review', unresolved: [{ group: 1, account: false, rows: [2] }] });

    await expect(stageVaultImport(edited, original, randomUUID)).resolves.toEqual({ status: 'already_applied' });

    await expect(stageVaultImport(edited, { ...original, requestId: randomUUID() }, randomUUID)).resolves.toMatchObject(
      { status: 'prepared', plan: { receiptOnly: true, skipped: [[1]] }, ledger: { movements: edited.movements } },
    );
  });

  it('requires separate decisions for two references against one unreferenced charge', async () => {
    const { bank, review, batch } = fixture();
    const accountId = review.accountId;
    const account = { id: accountId };
    const charge = review.rows[1].id;
    const ledger = postMovement(addAccount(emptyLedger(), accountId, review.account!), charge, {
      accountId,
      kind: 'expense',
      date: bank.date!,
      amountMinor: bank.amountMinor!,
      note: bank.note,
    });
    const second = { ...bank, source: { ...bank.source, row: 3, reference: 'TEST-2' } };
    const group = { account, rows: [bank, second], budgets: [] };
    const request = { ...batch, groups: [group] };
    const firstLink = { id: randomUUID(), row: bank, decision: { action: 'link' as const, targetId: charge } };
    const other = { id: randomUUID(), row: second };
    const reviewed = { account: null, accountId, budgets: [] };

    await expect(stageVaultImport(ledger, request, randomUUID)).resolves.toEqual({
      status: 'needs_review',
      unresolved: [{ group: 1, account: false, rows: [1, 2] }],
    });

    expect(() =>
      reviewGroup(ledger, group, { ...reviewed, rows: [firstLink, { ...other, decision: firstLink.decision }] }),
    ).toThrow('match_invalid');

    const reconciled = reviewGroup(ledger, group, {
      ...reviewed,
      rows: [firstLink, { ...other, decision: { action: 'post' } }],
    });

    expect(reconciled.movements.map(({ id, sources }) => ({ id, sources }))).toEqual([
      { id: charge, sources: [bank.source] },
      { id: other.id, sources: [second.source] },
    ]);
  });

  it('puts unsettled invoice evidence into review even when there is a matching charge', async () => {
    const { bank, review, batch } = fixture();
    const invoice = { ...review.rows[0].row, date: '2026-09-30', needsReview: false };
    const request = { ...batch, groups: [{ account: review.account, rows: [invoice, bank], budgets: [] }] };

    await expect(stageVaultImport(emptyLedger(), request, randomUUID)).resolves.toEqual({
      status: 'needs_review',
      unresolved: [{ group: 1, account: false, rows: [1] }],
    });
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

    expect(ledgerSchema.parse({ version: 1, accounts: [], movements: [] })).toEqual(emptyLedger());
    for (const field of ['path', 'url', 'file', 'apiKey', 'ownerId', 'approved']) {
      expect(importInput.safeParse({ ...batch, [field]: 'synthetic' }).success).toBe(false);
      expect(
        importInput.safeParse({
          ...batch,
          groups: [{ ...batch.groups[0], rows: [{ ...bank, source: { ...bank.source, [field]: 'synthetic' } }] }],
        }).success,
      ).toBe(false);
    }
    expect(
      importInput.safeParse({ ...batch, groups: [{ ...batch.groups[0], rows: Array(51).fill(bank) }] }).success,
    ).toBe(false);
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
