import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  classifyImportReconciliation,
  validateImportReconciliation,
  type ImportReconciliationDecision,
  type ImportReconciliationPlan,
} from './import-reconciliation';
import { applyImportReconciliation, recordImportReplay } from './import-reconciliation-apply';
import { type ImportBatch, type ImportRow } from './imports';
import {
  addAccount,
  archiveAccount,
  editMovement,
  emptyLedger,
  ledgerSchema,
  postMovement,
  voidMovement,
  type Ledger,
} from './ledger';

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
const invoice: ImportRow = { ...bank, source: { format: 'cfdi', reference: 'INVOICE-1' }, date: '2026-10-01' };

function batch(...rows: ImportRow[]): ImportBatch {
  return { requestId: randomUUID(), groups: [{ account: { id: accountId }, rows, budgets: [] }] };
}

function decide(plan: ImportReconciliationPlan, ...decisions: (ImportReconciliationDecision | undefined)[]) {
  return {
    ...plan,
    rows: plan.rows.map((entry, index) => ({ ...entry, decision: decisions[index] ?? entry.decision })),
  };
}

describe('transfer reconciliation', () => {
  const cardId = randomUUID();
  const debitId = randomUUID();
  const creditId = randomUUID();
  const debit: ImportRow = {
    ...bank,
    kind: 'transfer',
    category: null,
    note: 'Synthetic debt payment',
    transfer: { side: 'debit', counterpartyAccountId: cardId },
  };
  const credit: ImportRow = {
    ...debit,
    date: '2026-10-04',
    transfer: { side: 'credit', counterpartyAccountId: accountId },
  };
  const creditGroup = (...rows: ImportRow[]) => ({ account: { id: cardId }, rows, budgets: [] });
  const ledger = () =>
    addAccount(addAccount(emptyLedger(), accountId, account), cardId, { ...account, name: 'Synthetic card' });
  const manual = (before: Ledger, id = debitId, date = debit.date!) =>
    postMovement(before, id, {
      kind: 'transfer',
      accountId,
      destinationId: cardId,
      date,
      amountMinor: debit.amountMinor!,
      note: debit.note,
    });
  const pair = (): ImportBatch => {
    const input = batch(debit);

    input.groups.push(creditGroup(credit));

    return input;
  };
  const options = [
    { position: { group: 1, row: 1 }, movementId: debitId },
    { position: { group: 2, row: 1 }, movementId: creditId },
  ];

  it.each(['debit', 'credit'])('posts the %s leg and links the opposite leg in one batch', async (side) => {
    const before = ledger();
    const draft = await classifyImportReconciliation(before, pair(), options);

    expect(draft.rows).toMatchObject([
      { reason: 'competing_match', candidateIds: [creditId], decision: undefined },
      { reason: 'competing_match', candidateIds: [debitId], decision: undefined },
    ]);

    await expect(validateImportReconciliation(before, draft)).rejects.toThrow('import_decision_required');

    await expect(
      validateImportReconciliation(before, decide(draft, { action: 'skip' }, { action: 'link', targetId: debitId })),
    ).rejects.toThrow('match_invalid');

    const fromDebit = side === 'debit';
    const id = fromDebit ? debitId : creditId;
    const post = { action: 'post' } as const;
    const link = { action: 'link', targetId: id } as const;
    const approved = await validateImportReconciliation(
      before,
      decide(draft, fromDebit ? post : link, fromDebit ? link : post),
    );
    const saved = await applyImportReconciliation(before, approved, [accountId, cardId]);

    expect(ledgerSchema.parse(saved).movements).toMatchObject([
      {
        id,
        movement: { kind: 'transfer', accountId, destinationId: cardId, date: fromDebit ? debit.date : credit.date },
        sources: expect.arrayContaining([
          expect.objectContaining({
            transfer: {
              side: 'debit',
              accountId,
              counterpartyAccountId: cardId,
              date: debit.date,
              amountMinor: debit.amountMinor,
            },
          }),
          expect.objectContaining({
            transfer: {
              side: 'credit',
              accountId: cardId,
              counterpartyAccountId: accountId,
              date: credit.date,
              amountMinor: credit.amountMinor,
            },
          }),
        ]),
      },
    ]);
    expect(saved.imports[0].rowOutcomes).toMatchObject([
      { outcome: fromDebit ? 'post' : 'link', movementId: id },
      { outcome: fromDebit ? 'link' : 'post', movementId: id },
    ]);
  });

  it('requires review for a manual transfer and permits one claim per statement side', async () => {
    const before = manual(ledger(), debitId, '2026-10-03');
    const input = pair();

    input.groups[0].rows.push({ ...debit, source: { format: 'csv', reference: 'SYNTHETIC-2' } });
    const plan = await classifyImportReconciliation(before, input);

    expect(plan.rows.map(({ candidateIds, decision }) => [candidateIds, decision])).toEqual([
      [[debitId], undefined],
      [[debitId], undefined],
      [[debitId], undefined],
    ]);

    const link = { action: 'link', targetId: debitId } as const;

    await expect(validateImportReconciliation(before, decide(plan, link, link, link))).rejects.toThrow(
      'import_target_claimed',
    );

    const approved = await validateImportReconciliation(before, decide(plan, link, { action: 'skip' }, link));
    const saved = await applyImportReconciliation(before, approved, [accountId, cardId]);

    expect(saved.movements).toHaveLength(1);
    expect(saved.movements[0].movement.date).toBe('2026-10-03');

    const otherCredit = { ...credit, source: { ...credit.source, reference: 'OTHER-CREDIT' } };
    const newDate = { ...credit, date: '2026-10-07' };
    const replay = await classifyImportReconciliation(saved, {
      ...batch(),
      groups: [creditGroup(credit, otherCredit, newDate)],
    });

    expect(replay.rows.map(({ candidateIds, decision }) => [candidateIds, decision])).toEqual([
      [[], { action: 'skip' }],
      [[], undefined],
      [[], undefined],
    ]);

    const different = await classifyImportReconciliation(saved, {
      ...batch(),
      groups: [creditGroup(otherCredit, newDate)],
    });

    expect(different.rows.map(({ candidateIds, decision }) => [candidateIds, decision])).toEqual([
      [[debitId], undefined],
      [[debitId], undefined],
    ]);
  });

  it('keeps equal amounts distinct and never infers identity from amount and date', async () => {
    const before = ledger();
    const row = { ...debit, source: { format: 'csv' as const } };
    const plan = await classifyImportReconciliation(before, batch(row, row), [
      options[0],
      { position: { group: 1, row: 2 }, movementId: creditId },
    ]);
    const approved = await validateImportReconciliation(before, plan);
    const saved = await applyImportReconciliation(before, approved, [accountId]);

    expect(saved.movements.map(({ id }) => id)).toEqual([debitId, creditId]);

    const overlap = await classifyImportReconciliation(saved, batch({ ...row, note: 'Synthetic overlap' }));

    expect(overlap.rows).toMatchObject([{ candidateIds: [debitId, creditId] }]);
    expect(overlap.rows[0].decision).toBeUndefined();
  });

  it('requires review of an opposite-leg legacy expense within the booking window', async () => {
    const before = postMovement(ledger(), chargeId, {
      kind: 'expense',
      accountId,
      amountMinor: debit.amountMinor!,
      date: '2026-10-01',
      note: 'Synthetic legacy debit',
    });
    const draft = await classifyImportReconciliation(before, {
      ...batch(),
      groups: [creditGroup({ ...credit, source: { format: 'csv', reference: 'CREDIT-1' } })],
    });

    expect(draft.rows[0]).toMatchObject({ reason: 'legacy_transfer_match', allowedChoices: ['post', 'skip'] });
    expect(draft.rows[0].decision).toBeUndefined();
  });

  it('allows posting after a weak legacy match and keeps distant equal-amount legs independent', async () => {
    const olderCredit = { ...credit, date: '2026-09-04' };
    const before = postMovement(ledger(), chargeId, {
      kind: 'income',
      accountId: cardId,
      amountMinor: credit.amountMinor!,
      date: olderCredit.date,
      note: 'Synthetic income',
    });
    const input = batch(debit);

    input.groups.push(creditGroup({ ...olderCredit, source: { format: 'csv', reference: 'CREDIT-1' } }));

    const draft = await classifyImportReconciliation(before, input, options);

    expect(draft.rows).toMatchObject([
      { reason: 'new', decision: { action: 'post' }, candidateIds: [] },
      { reason: 'legacy_transfer_match', allowedChoices: ['post', 'skip'], candidateIds: [] },
    ]);
    expect(draft.rows[1].decision).toBeUndefined();

    await expect(
      validateImportReconciliation(before, decide(draft, undefined, { action: 'post' })),
    ).resolves.toBeDefined();
  });

  it('carries a legacy warning to a nearby opposite leg and blocks posting a verified legacy reference', async () => {
    const before = postMovement(ledger(), chargeId, {
      kind: 'income',
      accountId: cardId,
      amountMinor: credit.amountMinor!,
      date: '2026-09-27',
      note: 'Synthetic legacy payment',
    });

    before.movements[0].sources = [{ format: 'csv', reference: 'CREDIT-1' }];
    const input = batch(debit);

    input.groups.push(creditGroup({ ...credit, date: '2026-09-29', source: { format: 'csv', reference: 'CREDIT-1' } }));

    const draft = await classifyImportReconciliation(before, input, options);

    expect(draft.rows).toMatchObject([
      { reason: 'legacy_transfer_match', allowedChoices: ['post', 'skip'] },
      { reason: 'legacy_transfer_match', allowedChoices: ['skip'] },
    ]);
    expect(draft.rows.every(({ decision }) => decision === undefined)).toBe(true);

    await expect(
      validateImportReconciliation(before, decide(draft, { action: 'skip' }, { action: 'post' })),
    ).rejects.toThrow('import_decision_invalid');
  });

  it.each(['void', 'edit'])('requires review for a later opposite leg after a transfer %s', async (change) => {
    const before = manual(ledger(), debitId, '2026-10-01');
    const historical =
      change === 'void' ? voidMovement(before, debitId) : editMovement(before, debitId, { amountMinor: '950' });
    const laterCredit = { ...credit, date: '2026-10-03', source: { format: 'csv' as const, reference: 'CREDIT-1' } };
    const input = { ...batch(), groups: [creditGroup(laterCredit)] };
    const draft = await classifyImportReconciliation(historical, input);

    expect(draft.rows[0]).toMatchObject({
      reason: 'historical_match',
      allowedChoices: ['post', 'skip'],
      candidateIds: [],
    });
    expect(draft.rows[0].decision).toBeUndefined();

    const distant = await classifyImportReconciliation(historical, {
      ...input,
      groups: [creditGroup({ ...laterCredit, date: '2026-10-06' })],
    });

    expect(distant.rows[0]).toMatchObject({ reason: 'new', decision: { action: 'post' } });
  });

  it('ranks exact dates first while allowing a nearby transfer to be selected', async () => {
    const before = manual(
      manual(manual(ledger(), debitId, '2026-10-01'), creditId, '2026-10-03'),
      chargeId,
      '2026-09-28',
    );
    const input = { ...batch(), groups: [creditGroup({ ...credit, date: '2026-10-03' })] };
    const plan = await classifyImportReconciliation(before, input);

    expect(plan.rows[0].candidateIds).toEqual([creditId, debitId]);

    const approved = await validateImportReconciliation(before, decide(plan, { action: 'link', targetId: debitId }));
    const saved = await applyImportReconciliation(before, approved, [cardId]);

    expect(saved.movements[0]).toMatchObject({
      id: debitId,
      movement: { date: '2026-10-01' },
      sources: [{ transfer: { date: '2026-10-03' } }],
    });
    expect(saved.movements[1].sources).toBeUndefined();
  });

  it('reserves the original side of a replayed outcome reached through a learned file alias', async () => {
    const before = ledger();
    const original = batch(debit);
    const draft = await classifyImportReconciliation(before, original, [options[0]]);
    const approved = await validateImportReconciliation(before, draft);
    const saved = await applyImportReconciliation(before, approved, [accountId]);
    const file = { kind: 'file', digest: 'a'.repeat(64), position: { row: 2 } } as const;
    const aliased = await recordImportReplay(saved, original, [{ ...options[0], file }]);
    const input = batch({ ...debit, source: { format: 'csv', reference: 'OTHER-DEBIT' } });

    // A re-extraction can reinterpret the aliased row. Its saved debit still owns the debit claim.
    input.groups.push(creditGroup(credit, { ...credit, source: { format: 'csv', reference: 'OTHER-CREDIT' } }));

    const plan = await classifyImportReconciliation(aliased, input, [{ position: { group: 2, row: 1 }, file }]);

    expect(plan.rows).toMatchObject([
      { candidateIds: [], allowedChoices: ['post', 'skip'] },
      { reason: 'replay', recordedOutcome: { outcome: 'post', movementId: debitId, transferSide: 'debit' } },
      { candidateIds: [debitId], allowedChoices: ['post', 'skip', 'link'] },
    ]);

    const link = { action: 'link', targetId: debitId } as const;
    const forged = decide(plan, link, undefined, link);

    forged.rows[0].allowedChoices.push('link');
    forged.rows[0].candidateIds.push(debitId);

    await expect(validateImportReconciliation(aliased, forged)).rejects.toThrow('import_decision_invalid');

    await expect(
      validateImportReconciliation(aliased, decide(plan, { action: 'skip' }, undefined, link)),
    ).resolves.toBeDefined();
  });

  it('reserves the transfer side when replaying a saved verified-reference skip', async () => {
    const before = manual(ledger());

    before.movements[0].sources = [
      {
        ...debit.source,
        transfer: { ...debit.transfer!, accountId, date: debit.date!, amountMinor: debit.amountMinor! },
      },
    ];
    const file = { kind: 'file', digest: 'b'.repeat(64), position: { row: 2 } } as const;
    const fileOption = { position: options[0].position, file };
    const plan = await classifyImportReconciliation(before, batch(debit), [fileOption]);
    const approved = await validateImportReconciliation(before, plan);
    const saved = await applyImportReconciliation(before, approved, [accountId]);
    const otherDebit = { ...debit, source: { format: 'csv' as const, reference: 'OTHER-DEBIT' } };
    const replay = await classifyImportReconciliation(saved, batch(debit, otherDebit), [fileOption]);

    expect(replay.rows).toMatchObject([
      { reason: 'replay', recordedOutcome: { outcome: 'skip', transferClaim: { movementId: debitId, side: 'debit' } } },
      { candidateIds: [], allowedChoices: ['post', 'skip'] },
    ]);
  });

  it('saves distinct file outcomes for identical reference-free evidence without appending sources', async () => {
    let before = manual(ledger());
    const row = { ...debit, source: { format: 'csv' as const, row: 2 } };

    for (let version = 0; version < 33; version++) {
      const file = { kind: 'file', digest: version.toString(16).padStart(64, '0'), position: { row: 2 } } as const;
      const plan = await classifyImportReconciliation(before, batch(row), [{ position: options[0].position, file }]);
      const approved = await validateImportReconciliation(before, decide(plan, { action: 'link', targetId: debitId }));

      const saved = await applyImportReconciliation(before, approved, [accountId]);

      before = saved;
    }

    expect(before.movements[0].sources).toHaveLength(1);
    expect(before.imports).toHaveLength(33);
    expect(before.imports.every(({ rowOutcomes }) => rowOutcomes?.[0].sourceIdentity.kind === 'file')).toBe(true);
  });

  it('links an existing transfer with an archived counterparty but refuses to post', async () => {
    const before = archiveAccount(manual(ledger()), cardId);
    const draft = await classifyImportReconciliation(before, batch(debit));

    expect(draft.rows[0]).toMatchObject({ allowedChoices: ['skip', 'link'], candidateIds: [debitId] });

    await expect(validateImportReconciliation(before, decide(draft, { action: 'post' }))).rejects.toThrow(
      'import_decision_invalid',
    );

    const approved = await validateImportReconciliation(before, decide(draft, { action: 'link', targetId: debitId }));
    const saved = await applyImportReconciliation(before, approved, [accountId]);

    expect(saved.movements).toMatchObject([
      { id: debitId, sources: [{ transfer: { counterpartyAccountId: cardId } }] },
    ]);
  });

  it('requires distinct active same-currency accounts and keeps CFDI settlement separate', async () => {
    const other = randomUUID();
    const before = addAccount(archiveAccount(ledger(), cardId), other, { ...account, currency: 'USD' });
    const rows = [cardId, accountId, other, randomUUID()].map((counterpartyAccountId): ImportRow => ({
      ...debit,
      transfer: { side: 'debit', counterpartyAccountId },
    }));
    const plan = await classifyImportReconciliation(before, batch(...rows));

    expect(plan.rows.map(({ reason, allowedChoices }) => [reason, allowedChoices])).toEqual(
      rows.map(() => ['transfer_account_invalid', ['skip']]),
    );

    const cfdi = await classifyImportReconciliation(ledger(), batch({ ...debit, source: invoice.source }, invoice));

    expect(cfdi.rows.map(({ reason, allowedChoices }) => [reason, allowedChoices])).toEqual([
      ['incomplete', ['skip']],
      ['cfdi_evidence', ['post', 'skip']],
    ]);
  });

  it('keeps exact transfer outcomes final after edits and voids while reviewing changed references', async () => {
    const before = ledger();
    const file = { kind: 'file', digest: 'a'.repeat(64), position: { row: 2 } } as const;
    const draft = await classifyImportReconciliation(before, batch(debit), [{ ...options[0], file }]);
    const approved = await validateImportReconciliation(before, draft);
    const saved = await applyImportReconciliation(before, approved, [accountId]);
    const edited = editMovement(saved, debitId, { amountMinor: '950' });

    const changed = await classifyImportReconciliation(edited, batch({ ...debit, amountMinor: '950' }));

    expect(changed.rows).toMatchObject([{ reason: 'recorded_bank_reference' }]);
    expect(changed.rows[0].decision).toBeUndefined();

    const voided = voidMovement(edited, debitId);
    const replay = await classifyImportReconciliation(voided, batch({ ...debit, note: 'Re-extracted note' }), [
      { ...options[0], file },
    ]);

    expect(replay.rows).toMatchObject([
      { reason: 'replay', recordedOutcome: { outcome: 'post', movementId: debitId } },
    ]);

    const other = await classifyImportReconciliation(voided, batch({ ...debit, note: 'Other occurrence' }));

    expect(other.rows).toMatchObject([{ reason: 'voided_bank_reference', allowedChoices: ['post', 'skip'] }]);
  });
});
