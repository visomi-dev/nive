import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  classifyImportReconciliation,
  importReconciliationPlanDigest,
  validateImportReconciliation,
  type ImportReconciliationDecision,
  type ImportReconciliationPlan,
} from './import-reconciliation';
import { applyImportReconciliation } from './import-reconciliation-apply';
import { importReconciliationTargets } from './import-reconciliation-targets';
import { importDigest, type ImportBatch, type ImportRow } from './imports';
import { addAccount, editMovement, emptyLedger, ledgerSchema, postMovement, voidMovement, type Ledger } from './ledger';

const accountId = randomUUID();
const chargeId = randomUUID();
const account = { name: 'Synthetic account', currency: 'MXN' as const, openingMinor: '0' };

const bank: ImportRow = {
  source: { format: 'csv', reference: 'SYNTHETIC-1' },
  kind: 'expense',
  date: '2026-10-02',
  currency: 'MXN',
  amountMinor: '851',
  note: 'Synthetic stationery',
  category: 'Stationery',
  needsReview: false,
};
const withoutReference: ImportRow = { ...bank, source: { format: 'csv' } };
const invoice: ImportRow = {
  ...bank,
  source: { format: 'cfdi', reference: 'INVOICE-1' },
  cfdi: { type: 'standalone' },
  date: '2026-10-01',
};

function batch(...rows: ImportRow[]): ImportBatch {
  return { requestId: randomUUID(), groups: [{ account: { id: accountId }, rows, budgets: [] }] };
}

function testLedger(reference?: string): Ledger {
  const ledger = postMovement(addAccount(emptyLedger(), accountId, account), chargeId, {
    accountId,
    kind: 'expense',
    amountMinor: bank.amountMinor!,
    date: bank.date!,
    note: bank.note,
  });

  if (reference) {
    ledger.movements[0].sources = [{ format: 'pdf', reference }];
  }

  return ledger;
}

function ledgerWithExpenseDates(dates: string[]): Ledger {
  return dates.reduce(
    (ledger, date) =>
      postMovement(ledger, randomUUID(), {
        accountId,
        kind: 'expense',
        amountMinor: bank.amountMinor!,
        date,
        note: 'Synthetic subscription',
      }),
    addAccount(emptyLedger(), accountId, account),
  );
}

function decide(plan: ImportReconciliationPlan, ...decisions: (ImportReconciliationDecision | undefined)[]) {
  return {
    ...plan,
    rows: plan.rows.map((entry, index) => ({ ...entry, decision: decisions[index] ?? entry.decision })),
  };
}

it('binds the approved transfer side and counterparty to the batch and plan digests', async () => {
  const destinationId = randomUUID();
  const ledger = addAccount(addAccount(emptyLedger(), accountId, account), destinationId, account);
  const debit: ImportRow = {
    ...bank,
    kind: 'transfer',
    category: null,
    transfer: { side: 'debit', counterpartyAccountId: destinationId },
  };
  const input = batch(debit);
  const plan = await classifyImportReconciliation(ledger, input);
  const originalDigest = await importReconciliationPlanDigest(plan);
  const batchDigest = await importDigest(input);

  for (const transfer of [
    { side: 'credit', counterpartyAccountId: destinationId },
    { side: 'debit', counterpartyAccountId: randomUUID() },
  ] as const) {
    const changed = { ...input, groups: [{ ...input.groups[0], rows: [{ ...debit, transfer }] }] };
    const changedPlan = await classifyImportReconciliation(ledger, changed);

    await expect(importDigest(changed)).resolves.not.toBe(batchDigest);

    await expect(importReconciliationPlanDigest(changedPlan)).resolves.not.toBe(originalDigest);

    await expect(validateImportReconciliation(ledger, { ...plan, batch: changed })).rejects.toThrow(
      'import_plan_invalid',
    );
  }
});

describe('import reconciliation', () => {
  it('only auto-skips a recorded bank reference in the same account and direction', async () => {
    const ledger = testLedger('synthetic-1');
    const otherAccountId = randomUUID();
    const input = batch(bank, { ...bank, kind: 'income' });

    input.groups.push({ account: { id: otherAccountId }, rows: [bank], budgets: [] });
    const plan = await classifyImportReconciliation(addAccount(ledger, otherAccountId, account), input);

    expect(plan.rows.map(({ reason, candidateIds, decision }) => ({ reason, candidateIds, decision }))).toEqual([
      { reason: 'recorded_bank_reference', candidateIds: [], decision: { action: 'skip' } },
      { reason: 'new', candidateIds: [], decision: { action: 'post' } },
      { reason: 'new', candidateIds: [], decision: { action: 'post' } },
    ]);
    const refund = await classifyImportReconciliation(ledger, batch({ ...withoutReference, kind: 'income' }));

    expect(refund.rows[0]).toMatchObject({ reason: 'new', candidateIds: [] });
  });

  it('claims each recorded movement for the first matching row and requires choices for other rows with its reference', async () => {
    const ledger = testLedger('synthetic-1');
    const differentDate = { ...bank, date: '2026-11-02' };
    const differentAmount = { ...bank, amountMinor: '925' };
    const replacementId = randomUUID();
    const plan = await classifyImportReconciliation(ledger, batch(differentDate, bank, bank, differentAmount), [
      { position: { group: 1, row: 1 }, movementId: replacementId },
    ]);

    expect(plan.rows.map(({ allowedChoices, decision }) => [allowedChoices, decision])).toEqual([
      [['post', 'skip'], undefined],
      [['skip'], { action: 'skip' }],
      [['post', 'skip'], undefined],
      [['post', 'skip'], undefined],
    ]);

    await expect(validateImportReconciliation(ledger, plan)).rejects.toThrow('import_decision_required');

    await expect(
      validateImportReconciliation(ledger, decide(plan, { action: 'post' }, { action: 'post' })),
    ).rejects.toThrow('import_decision_invalid');

    const reviewed = decide(plan, { action: 'post' }, undefined, { action: 'skip' }, { action: 'skip' });
    const approved = await validateImportReconciliation(ledger, reviewed);
    const updated = await applyImportReconciliation(ledger, approved, [accountId]);

    expect(updated.movements).toMatchObject([
      { id: chargeId },
      { id: replacementId, movement: { date: differentDate.date } },
    ]);
    expect(updated.imports[0].rowOutcomes?.map(({ outcome }) => outcome)).toEqual(['post', 'skip', 'skip', 'skip']);
  });

  it('keeps distinct bank references separate even when their values match', async () => {
    const other = { ...bank, source: { format: 'xlsx' as const, reference: 'SYNTHETIC-2' } };
    const ledger = testLedger('SYNTHETIC-3');
    const plan = await classifyImportReconciliation(ledger, batch(bank, other));

    expect(plan.rows.map(({ reason, candidateIds }) => [reason, candidateIds])).toEqual([
      ['new', []],
      ['new', []],
    ]);

    await expect(validateImportReconciliation(ledger, plan)).resolves.toMatchObject({ rows: plan.rows });
  });

  it('lets a complete uncategorized CSV row post without adding a category', async () => {
    const ledger = addAccount(emptyLedger(), accountId, account);
    const plan = await classifyImportReconciliation(ledger, batch({ ...bank, category: null }), [
      { position: { group: 1, row: 1 }, movementId: chargeId },
    ]);

    expect(plan.rows[0].decision).toEqual({ action: 'post' });
    const approved = await validateImportReconciliation(ledger, plan);
    const updated = await applyImportReconciliation(ledger, approved, [accountId]);

    expect(updated.movements[0]).toMatchObject({ id: chargeId, sources: [bank.source] });
    expect(updated.movements[0].category).toBeUndefined();
  });

  it.each([false, true])('reserves a recorded bank match for the automatic skip (first: %s)', async (first) => {
    const ledger = testLedger('synthetic-1');
    const availableId = randomUUID();
    const current = postMovement(ledger, availableId, ledger.movements[0].movement);
    const plan = await classifyImportReconciliation(
      current,
      batch(...(first ? [bank, withoutReference] : [withoutReference, bank])),
    );
    const index = first ? 1 : 0;

    expect(plan.rows[1 - index]).toMatchObject({ reason: 'recorded_bank_reference', decision: { action: 'skip' } });
    expect(plan.rows[index]).toMatchObject({ candidateIds: [availableId], allowedChoices: ['post', 'skip', 'link'] });

    const rows = [...plan.rows];

    rows[index] = { ...rows[index], candidateIds: [chargeId], decision: { action: 'link', targetId: chargeId } };

    await expect(validateImportReconciliation(current, { ...plan, rows })).rejects.toThrow('match_invalid');
  });

  it('requires a decision for each repeated reference and permits only one row to record it', async () => {
    const ledger = addAccount(emptyLedger(), accountId, account);
    const second = { ...bank, source: { format: 'xlsx' as const, reference: 'synthetic-1' } };
    const plan = await classifyImportReconciliation(ledger, batch(bank, second));

    expect(plan.rows).toMatchObject([
      { reason: 'repeated_reference', competingPositions: [{ group: 1, row: 2 }] },
      { reason: 'repeated_reference', competingPositions: [{ group: 1, row: 1 }] },
    ]);

    await expect(validateImportReconciliation(ledger, plan)).rejects.toThrow('import_decision_required');

    await expect(
      validateImportReconciliation(ledger, decide(plan, { action: 'post' }, { action: 'post' })),
    ).rejects.toThrow('duplicate_reference');

    await expect(
      validateImportReconciliation(ledger, decide(plan, { action: 'skip' }, { action: 'post' })),
    ).resolves.toBeDefined();
  });

  it('requires an explicit post or skip for a reference found only on a voided movement', async () => {
    const ledger = voidMovement(testLedger('synthetic-1'), chargeId);
    const plan = await classifyImportReconciliation(ledger, batch(bank));

    expect(plan.rows[0]).toMatchObject({
      reason: 'voided_bank_reference',
      allowedChoices: ['post', 'skip'],
      candidateIds: [],
    });
    expect(plan.rows[0].decision).toBeUndefined();

    await expect(validateImportReconciliation(ledger, plan)).rejects.toThrow('import_decision_required');

    await expect(validateImportReconciliation(ledger, decide(plan, { action: 'post' }))).resolves.toBeDefined();

    await expect(validateImportReconciliation(ledger, decide(plan, { action: 'skip' }))).resolves.toBeDefined();
  });

  it('surfaces all rows competing to link an existing movement and rejects a second claim', async () => {
    const ledger = testLedger();
    const input = batch(withoutReference);

    input.groups.push({ ...input.groups[0] });
    const plan = await classifyImportReconciliation(ledger, input);
    const link = { action: 'link', targetId: chargeId } as const;

    expect(plan.rows).toMatchObject([
      { reason: 'competing_match', candidateIds: [chargeId], competingPositions: [{ group: 2, row: 1 }] },
      { reason: 'competing_match', candidateIds: [chargeId], competingPositions: [{ group: 1, row: 1 }] },
    ]);
    expect(plan.rows[0].decision).toBeUndefined();

    await expect(validateImportReconciliation(ledger, decide(plan, link, link))).rejects.toThrow(
      'import_target_claimed',
    );

    const firstLink = await validateImportReconciliation(ledger, decide(plan, link, { action: 'skip' }));
    const secondLink = await validateImportReconciliation(ledger, decide(plan, { action: 'skip' }, link));
    const firstDigest = await importReconciliationPlanDigest(firstLink);
    const secondDigest = await importReconciliationPlanDigest(secondLink);

    expect(firstDigest).not.toBe(secondDigest);
  });

  it('permits cross-date links for CFDI and rejects a forged bank candidate', async () => {
    const ledger = testLedger();
    const plan = await classifyImportReconciliation(ledger, batch(invoice, { ...bank, date: invoice.date }));
    const link = { action: 'link', targetId: chargeId } as const;

    expect(plan.rows[0]).toMatchObject({ reason: 'cfdi_evidence', candidateIds: [chargeId] });
    expect(plan.rows[0].decision).toBeUndefined();
    expect(plan.rows[1]).toMatchObject({ reason: 'new', candidateIds: [] });

    await expect(validateImportReconciliation(ledger, decide(plan, link))).resolves.toBeDefined();

    const forged = decide(plan, { action: 'skip' }, link);

    forged.rows[1].candidateIds = [chargeId];
    forged.rows[1].allowedChoices = ['post', 'skip', 'link'];

    await expect(validateImportReconciliation(ledger, forged)).rejects.toThrow('import_decision_invalid');
  });

  it('offers only the nearby monthly subscription charge and applies a confirmed CFDI link', async () => {
    const dates = Array.from({ length: 12 }, (_, index) => `2025-${String(index + 1).padStart(2, '0')}-02`);
    const ledger = ledgerWithExpenseDates(dates);
    const targetId = ledger.movements[11].id;
    const plan = await classifyImportReconciliation(ledger, batch({ ...invoice, date: '2026-01-01' }));

    expect(plan.rows[0]).toMatchObject({
      reason: 'cfdi_evidence',
      allowedChoices: ['post', 'skip', 'link'],
      candidateIds: [targetId],
    });
    expect(plan.rows[0].decision).toBeUndefined();

    const approved = await validateImportReconciliation(ledger, decide(plan, { action: 'link', targetId }));
    const updated = await applyImportReconciliation(ledger, approved, [accountId]);

    expect(updated.movements).toHaveLength(12);
    expect(updated.movements.find(({ id }) => id === targetId)?.sources).toEqual([invoice.source]);
    expect(updated.imports[0].rowOutcomes).toMatchObject([{ outcome: 'link', movementId: targetId }]);
  });

  it('includes both CFDI date window endpoints and excludes dates just outside them', async () => {
    const ledger = ledgerWithExpenseDates([
      '2026-08-27',
      '2026-10-08',
      '2026-08-26',
      '2026-10-09',
      ...Array<string>(8).fill('2026-07-01'),
    ]);
    const [earliest, latest] = ledger.movements;
    const plan = await classifyImportReconciliation(ledger, batch(invoice));

    expect(plan.rows[0].candidateIds).toEqual([earliest.id, latest.id]);
  });

  it('keeps distant CFDI candidates when exactly ten matches qualify', async () => {
    const ledger = ledgerWithExpenseDates(['2026-10-02', ...Array<string>(9).fill('2026-07-01')]);
    const plan = await classifyImportReconciliation(ledger, batch(invoice));

    expect(plan.rows[0]).toMatchObject({
      reason: 'cfdi_evidence',
      allowedChoices: ['post', 'skip', 'link'],
      candidateIds: ledger.movements.map(({ id }) => id),
    });
  });

  it.each([
    ['more than ten', '2026-10-02'],
    ['no', '2026-07-01'],
  ])('requires skip when the CFDI date window leaves %s candidates', async (_, date) => {
    const ledger = ledgerWithExpenseDates(Array<string>(11).fill(date));
    const plan = await classifyImportReconciliation(ledger, batch(invoice));

    expect(plan.rows[0]).toMatchObject({ reason: 'too_many_matches', allowedChoices: ['skip'], candidateIds: [] });
    expect(plan.rows[0].decision).toBeUndefined();
  });

  it('keeps bank candidates restricted to the booking date', async () => {
    const ledger = ledgerWithExpenseDates(['2026-10-02', ...Array<string>(11).fill('2026-09-30')]);
    const plan = await classifyImportReconciliation(ledger, batch(bank));

    expect(plan.rows[0]).toMatchObject({
      reason: 'possible_match',
      allowedChoices: ['post', 'skip', 'link'],
      candidateIds: [ledger.movements[0].id],
    });
  });

  it('lets an invoice link to a proposed bank post only when that post is approved', async () => {
    const ledger = addAccount(emptyLedger(), accountId, account);
    const plan = await classifyImportReconciliation(ledger, batch(invoice, bank), [
      { position: { group: 1, row: 2 }, movementId: chargeId },
    ]);
    const link = { action: 'link', targetId: chargeId } as const;

    expect(plan.rows[0].candidateIds).toEqual([chargeId]);

    await expect(validateImportReconciliation(ledger, decide(plan, link))).resolves.toBeDefined();

    await expect(validateImportReconciliation(ledger, decide(plan, link, { action: 'skip' }))).rejects.toThrow(
      'match_invalid',
    );
  });

  it('requires an explicit skip for a recorded CFDI reference from a different occurrence', async () => {
    const ledger = testLedger();

    ledger.movements[0].sources = [invoice.source];
    const plan = await classifyImportReconciliation(ledger, batch(invoice));

    expect(plan.rows[0]).toMatchObject({
      reason: 'recorded_cfdi_reference',
      allowedChoices: ['skip'],
      candidateIds: [],
    });

    await expect(validateImportReconciliation(ledger, plan)).rejects.toThrow('import_decision_required');

    await expect(validateImportReconciliation(ledger, decide(plan, { action: 'post' }))).rejects.toThrow(
      'import_decision_invalid',
    );
  });

  it('offers an explicit post after a CFDI reference is voided, while retaining the row completeness checks', async () => {
    const ledger = testLedger();

    ledger.movements[0].sources = [invoice.source];
    const voided = voidMovement(ledger, chargeId);
    const plan = await classifyImportReconciliation(voided, batch(invoice, { ...invoice, needsReview: true }));

    expect(plan.rows).toMatchObject([
      { reason: 'voided_cfdi_reference', allowedChoices: ['post', 'skip'] },
      { reason: 'voided_cfdi_reference', allowedChoices: ['skip'] },
    ]);
    expect(plan.rows[0].decision).toBeUndefined();

    await expect(
      validateImportReconciliation(voided, decide(plan, { action: 'post' }, { action: 'skip' })),
    ).resolves.toBeDefined();
  });

  it('includes all distinct bank and CFDI references in the link target details', async () => {
    const ledger = testLedger();

    ledger.movements[0].sources = [bank.source, { ...bank.source, row: 4 }, invoice.source];
    const plan = await classifyImportReconciliation(ledger, batch(withoutReference));

    expect(importReconciliationTargets(ledger, plan)).toEqual([
      {
        id: chargeId,
        date: bank.date,
        note: bank.note,
        bankReferences: ['SYNTHETIC-1'],
        cfdiReferences: ['INVOICE-1'],
      },
    ]);
  });

  it('assigns distinct batch identities to identical reference-less rows', async () => {
    const ledger = addAccount(emptyLedger(), accountId, account);
    const input = batch(withoutReference, withoutReference);
    const plan = await classifyImportReconciliation(ledger, input);
    const digest = await importDigest(input);

    expect(plan.rows.map(({ sourceIdentity, decision }) => ({ sourceIdentity, decision }))).toEqual([
      { sourceIdentity: { kind: 'batch', digest, position: { group: 1, row: 1 } }, decision: { action: 'post' } },
      { sourceIdentity: { kind: 'batch', digest, position: { group: 1, row: 2 } }, decision: { action: 'post' } },
    ]);
    const replay = await classifyImportReconciliation(ledger, { ...input, requestId: randomUUID() });

    expect(replay.rows).toEqual(plan.rows);
  });

  it('returns saved file outcomes after editing and regrouping, and rejects reopening', async () => {
    const ledger = testLedger();
    const original = batch(withoutReference, withoutReference);
    const digest = await importDigest(original);
    const file = { kind: 'file' as const, digest: 'a'.repeat(64), position: { sheet: 'Synthetic', row: 8 } };
    const skipped = { ...file, position: { ...file.position, row: 9 } };

    ledger.imports.push({
      id: original.requestId,
      digest,
      finalPlanDigest: 'b'.repeat(64),
      rowOutcomes: [
        { sourceIdentity: file, outcome: 'post', movementId: chargeId },
        { sourceIdentity: skipped, outcome: 'skip' },
      ],
    });
    const edited = editMovement(ledger, chargeId, { date: '2026-10-03', note: 'Edited synthetic note' });
    const byBatch = await classifyImportReconciliation(edited, { ...original, requestId: randomUUID() });

    expect(byBatch.rows.map(({ recordedOutcome }) => recordedOutcome)).toEqual(ledger.imports[0].rowOutcomes);
    const approved = await validateImportReconciliation(edited, byBatch);

    await expect(applyImportReconciliation(edited, approved, [null])).resolves.toBe(edited);

    const regrouped = batch(withoutReference);

    regrouped.groups.push({ ...regrouped.groups[0] });
    const plan = await classifyImportReconciliation(edited, regrouped, [
      { position: { group: 1, row: 1 }, file: skipped },
      { position: { group: 2, row: 1 }, file: { ...file, digest: file.digest.toUpperCase() }, movementId: chargeId },
    ]);

    expect(plan.rows).toMatchObject([
      { reason: 'replay', allowedChoices: [], recordedOutcome: { sourceIdentity: skipped, outcome: 'skip' } },
      {
        reason: 'replay',
        allowedChoices: [],
        recordedOutcome: { sourceIdentity: file, outcome: 'post', movementId: chargeId },
      },
    ]);

    expect(plan.rows.every(({ decision }) => decision === undefined)).toBe(true);

    await expect(validateImportReconciliation(edited, plan)).resolves.toMatchObject({ rows: plan.rows });

    await expect(validateImportReconciliation(edited, decide(plan, { action: 'post' }))).rejects.toThrow(
      'import_decision_invalid',
    );

    await expect(validateImportReconciliation(edited, decide(plan, undefined, { action: 'post' }))).rejects.toThrow(
      'import_decision_invalid',
    );
  });

  it('uses structured-batch receipts for replay and sends a historical match to review for an overlapping batch', async () => {
    const ledger = testLedger();
    const input = batch(withoutReference);
    const digest = await importDigest(input);
    const initial = await classifyImportReconciliation(ledger, input);
    const [row] = initial.rows;

    ledger.imports.push({
      id: input.requestId,
      digest,
      rowOutcomes: [{ sourceIdentity: row.sourceIdentity, outcome: 'link', movementId: chargeId }],
    });
    const edited = editMovement(ledger, chargeId, { date: '2026-10-03' });
    const replay = await classifyImportReconciliation(edited, { ...input, requestId: randomUUID() });
    const replayWithFile = await classifyImportReconciliation(edited, { ...input, requestId: randomUUID() }, [
      { position: { group: 1, row: 1 }, file: { kind: 'file', digest: 'a'.repeat(64), position: { row: 8 } } },
    ]);
    const overlap = await classifyImportReconciliation(edited, batch(withoutReference, bank));

    expect(replay.rows[0]).toMatchObject({
      reason: 'replay',
      recordedOutcome: { outcome: 'link', movementId: chargeId },
    });
    expect(replayWithFile.rows[0].recordedOutcome).toEqual(replay.rows[0].recordedOutcome);
    expect(overlap.rows[0]).toMatchObject({
      reason: 'historical_match',
      allowedChoices: ['post', 'skip'],
      candidateIds: [],
    });
    expect(overlap.rows[0].decision).toBeUndefined();
  });

  it('preserves a matching receipt-only runtime record when approving a batch with file metadata', async () => {
    const ledger = testLedger();
    const input = batch(bank);
    const digest = await importDigest(input);

    ledger.imports.push({ id: randomUUID(), digest, finalPlanDigest: 'a'.repeat(64) });
    const draft = await classifyImportReconciliation(ledger, input, [
      { position: { group: 1, row: 1 }, file: { kind: 'file', digest: 'c'.repeat(64), position: { row: 3 } } },
    ]);
    const approved = await validateImportReconciliation(ledger, draft);

    await expect(applyImportReconciliation(ledger, approved, [accountId])).resolves.toBe(ledger);
  });

  it('requires a final digest on receipt-only records and a movement ID on links and posts', () => {
    const legacy = { id: randomUUID(), digest: '1'.repeat(64) };
    const sourceIdentity = { kind: 'batch', digest: legacy.digest, position: { group: 1, row: 1 } };
    const updated = {
      id: randomUUID(),
      digest: legacy.digest,
      finalPlanDigest: '2'.repeat(64),
      rowOutcomes: [{ sourceIdentity, outcome: 'post', movementId: chargeId }],
    };

    const receiptOnly = { ...legacy, finalPlanDigest: '3'.repeat(64) };

    expect(ledgerSchema.safeParse({ ...emptyLedger(), imports: [legacy] }).success).toBe(false);
    expect(ledgerSchema.parse({ ...emptyLedger(), imports: [receiptOnly, updated] }).imports).toEqual([
      receiptOnly,
      updated,
    ]);
    expect(
      ledgerSchema.safeParse({
        ...emptyLedger(),
        imports: [{ ...updated, rowOutcomes: [{ sourceIdentity, outcome: 'link' }] }],
      }).success,
    ).toBe(false);
  });

  it('rejects a non-candidate, a target voided since review, and a link without a target ID', async () => {
    const ledger = testLedger();
    const plan = await classifyImportReconciliation(ledger, batch(withoutReference));
    const wrongId = randomUUID();
    const forged = decide(plan, { action: 'link', targetId: wrongId });

    forged.rows[0].candidateIds = [wrongId];

    expect(plan.rows[0]).toMatchObject({ reason: 'possible_match', candidateIds: [chargeId] });

    await expect(validateImportReconciliation(ledger, plan)).rejects.toThrow('import_decision_required');

    await expect(validateImportReconciliation(ledger, forged)).rejects.toThrow('match_invalid');

    await expect(
      validateImportReconciliation(
        voidMovement(ledger, chargeId),
        decide(plan, { action: 'link', targetId: chargeId }),
      ),
    ).rejects.toThrow('import_decision_invalid');

    await expect(
      validateImportReconciliation(ledger, { ...plan, rows: [{ ...plan.rows[0], decision: { action: 'link' } }] }),
    ).rejects.toThrow('import_plan_invalid');
  });
});
