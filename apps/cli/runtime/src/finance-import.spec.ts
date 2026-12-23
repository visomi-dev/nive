import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  addAccount,
  applyDebtPlan,
  budgetPeriodContaining,
  budgetViewForPeriod,
  editMovement,
  importDigest,
  importPlanSchema,
  proposeDebtPlan,
  sha256,
  voidMovement,
} from '@nive/finance';
import { expect, it, vi } from 'vitest';

import { reviewMcpImport } from './bootstrap-mcp';
import { readFinancePlan } from './finance-cli';
import { financeFailure, financeInput } from './finance-errors';
import {
  accountId,
  addMatchingMovement,
  ambiguousBatch,
  batch,
  file,
  importFixture,
  importRow,
  movementId,
  referenceLess,
  repeatedChoices,
  request,
  requestId,
} from './finance-import.fixture';
import {
  importApprovalDigest,
  importSelectionsSchema,
  runtimeImportPlanDigest,
  selectImportDecisions,
  type RuntimeImportBatch,
} from './import-plan';
import { reviewInTerminal } from './terminal';

it('binds both transfer endpoints and an opposite-leg link to MCP and terminal approval', async () => {
  const { client, invoke, ledger, save, prepare, apply, write } = importFixture();
  const cardId = randomUUID();
  const before = addAccount(ledger(), cardId, {
    name: 'Synthetic card',
    currency: 'MXN',
    openingMinor: '-10000',
    profile: {
      kind: 'debt',
      subtype: 'credit_card',
      annualRateBps: 0,
      minimumPaymentMinor: '1000',
      paymentDay: 15,
      statementCutDay: 20,
    },
  });
  const today = '2026-09-15';
  const debt = await proposeDebtPlan(
    before,
    { currency: 'MXN', strategy: 'avalanche', monthlyCapMinor: '1500', startMonth: '2026-10' },
    today,
  );

  expect(debt.proposal).not.toBeNull();
  const planned = await applyDebtPlan(before, debt.proposal!, today);

  save(planned);

  const row = {
    ...importRow,
    kind: 'transfer' as const,
    category: null,
    transfer: { side: 'debit' as const, counterpartyAccountId: cardId },
  };
  const input: RuntimeImportBatch = {
    requestId: randomUUID(),
    groups: [
      { account: { id: accountId }, rows: [row], budgets: [] },
      {
        account: { id: cardId },
        rows: [
          {
            ...row,
            date: '2026-10-13',
            transfer: { side: 'credit', counterpartyAccountId: accountId },
          },
        ],
        budgets: [],
      },
    ],
  };
  const stale = await prepare(input);
  const competing = await prepare({ ...input, requestId: randomUUID() });
  const choices = { group_1_row_1: 'post', group_2_row_1: 'link_1' };
  const output = vi.fn();
  const question = vi.fn().mockResolvedValueOnce('1').mockResolvedValueOnce('3').mockResolvedValueOnce('y');

  await expect(
    reviewInTerminal({ kind: 'import', plan: stale }, { isTTY: true, write: output, question }),
  ).resolves.toBeDefined();

  expect(output.mock.calls.flat().join('')).toContain(
    'Link 1 · 2026-10-12 · "Synthetic books" · "Synthetic cash" → "Synthetic card"',
  );

  // A write from another writer invalidates the review without saving partial evidence or a receipt.
  write.mockRejectedValueOnce(new Error('sync_conflict'));

  await expect(apply(stale, undefined, choices)).rejects.toThrow('sync_conflict');

  expect(ledger()).toMatchObject({ movements: [], imports: [] });

  client.elicitInput.mockResolvedValueOnce({ action: 'accept', content: choices });
  const approved = await reviewMcpImport(input, client, '/synthetic', request, invoke);

  expect(approved).toEqual({ status: 'applied' });

  await expect(apply(competing, undefined, choices)).rejects.toThrow('plan_changed');

  expect(ledger().imports).toHaveLength(1);
  expect(client.elicitInput.mock.lastCall?.[0]).toMatchObject({
    message: expect.stringContaining('"Synthetic cash" → "Synthetic card"'),
    requestedSchema: {
      properties: {
        group_2_row_1: {
          oneOf: expect.arrayContaining([
            { const: 'link_1', title: expect.stringContaining('"Synthetic cash" → "Synthetic card"') },
          ]),
        },
      },
    },
  });
  const withFiles = {
    ...input,
    groups: input.groups.map(({ rows, ...group }, i) => ({
      ...group,
      rows: [{ ...rows[0], file: { ...file, digest: String(i + 1).repeat(64) } }],
    })),
  };

  await expect(reviewMcpImport(withFiles, client, '/synthetic', request, invoke)).resolves.toEqual({
    status: 'already_applied',
  });

  expect(ledger().imports).toHaveLength(1);

  // Terminal preparation retains its existing replay behavior.
  await expect(invoke('/synthetic', { kind: 'prepare-import', batch: withFiles }, request.signal)).resolves.toEqual({
    status: 'already_applied',
  });

  expect(ledger().imports[1].rowOutcomes).toMatchObject([
    { outcome: 'post', sourceIdentity: { kind: 'file', ...withFiles.groups[0].rows[0].file } },
    { outcome: 'link', sourceIdentity: { kind: 'file', ...withFiles.groups[1].rows[0].file } },
  ]);
  const reextracted = await prepare({
    ...withFiles,
    requestId: randomUUID(),
    groups: withFiles.groups.map(({ rows, ...group }) => ({
      ...group,
      rows: [{ ...rows[0], note: 'Synthetic re-extraction' }],
    })),
  });

  await expect(apply(reextracted)).resolves.toEqual({ status: 'already_applied' });

  expect(ledger().movements).toMatchObject([
    { movement: { kind: 'transfer', accountId, destinationId: cardId, date: row.date } },
  ]);
  expect(
    budgetViewForPeriod(ledger(), budgetPeriodContaining('monthly', row.date), row.date).debtPayments,
  ).toMatchObject([{ accountId: cardId, paidMinor: '725', remainingMinor: '775' }]);
});

it('requires one valid MCP choice per repeated row and commits only after approval', async () => {
  const { client, invoke, ledger, write, receivedApproval } = importFixture();
  const review = () => reviewMcpImport(batch, client, '/synthetic', request, invoke);

  await expect(review()).resolves.toEqual({ status: 'decline' });

  expect(invoke.mock.calls.map(([, command]) => command.kind)).toEqual(['prepare-import']);
  expect(client.elicitInput.mock.lastCall?.[0]).toMatchObject({
    mode: 'form',
    message: expect.stringMatching(/Draft SHA-256 [a-f0-9]{64}[\s\S]*reference repeated in this batch/),
    requestedSchema: {
      required: ['group_1_row_1', 'group_1_row_2'],
      properties: {
        group_1_row_1: {
          oneOf: [
            { const: 'post', title: 'Post' },
            { const: 'skip', title: 'Skip' },
          ],
        },
      },
    },
  });

  client.elicitInput.mockResolvedValueOnce({ action: 'accept', content: { group_1_row_1: 'post' } });

  await expect(review()).resolves.toMatchObject({ error: 'import_decision_required' });

  client.elicitInput.mockResolvedValueOnce({
    action: 'accept',
    content: { ...repeatedChoices, group_1_row_2: 'link_1' },
  });

  await expect(review()).resolves.toMatchObject({ error: 'import_decision_invalid' });

  client.elicitInput.mockResolvedValueOnce({
    action: 'accept',
    content: { ...repeatedChoices, group_1_row_2: 'post' },
  });

  await expect(review()).resolves.toMatchObject({ error: 'duplicate_reference' });

  expect(write).not.toHaveBeenCalled();

  client.elicitInput.mockResolvedValueOnce({ action: 'accept', content: repeatedChoices });

  await expect(review()).resolves.toEqual({ status: 'applied' });

  const displayed = /Draft SHA-256 ([a-f0-9]{64})/.exec(client.elicitInput.mock.lastCall?.[0].message)?.[1];
  const [, command] = invoke.mock.lastCall!;

  if (command.kind !== 'apply-plan' || !('batch' in command.plan)) {
    throw new Error('expected_import_plan');
  }

  const draftDigest = await runtimeImportPlanDigest(command.plan);
  const expectedApproval = await sha256(JSON.stringify({ draftDigest: displayed, selections: repeatedChoices }));

  expect(displayed).toBe(draftDigest);
  expect(command.importSelections).toEqual(repeatedChoices);
  expect(receivedApproval).toHaveBeenLastCalledWith(expectedApproval);
  expect(ledger().movements).toHaveLength(1);
  expect(ledger().movements[0].sources).toEqual([importRow.source]);
  expect(ledger().budgets).toEqual([{ ...batch.groups[0].budgets[0], accountId }]);
  const digest = await importDigest(batch);

  expect(ledger().imports).toMatchObject([
    {
      id: requestId,
      digest,
      finalPlanDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      rowOutcomes: [{ outcome: 'post', movementId: ledger().movements[0].id }, { outcome: 'skip' }],
    },
  ]);
  expect(write).toHaveBeenCalledOnce();
});

it('approves exactly the MCP digest shown for an uncategorized import with no unresolved rows', async () => {
  const { client, invoke, ledger, receivedApproval } = importFixture();
  const group = { ...batch.groups[0], rows: [{ ...importRow, category: null }], budgets: [] };

  client.elicitInput.mockResolvedValueOnce({ action: 'accept' });

  await expect(reviewMcpImport({ ...batch, groups: [group] }, client, '/synthetic', request, invoke)).resolves.toEqual({
    status: 'applied',
  });

  const { finalPlanDigest } = ledger().imports[0];

  expect(finalPlanDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(client.elicitInput.mock.lastCall?.[0]).toMatchObject({
    message: expect.stringContaining(`\nSHA-256 ${finalPlanDigest}\n`),
    requestedSchema: { type: 'object', properties: {} },
  });
  expect(receivedApproval).toHaveBeenCalledWith(finalPlanDigest);
  expect(ledger().movements[0].category).toBeUndefined();
});

it('returns a generic error for an MCP selection with an unexpected bank reference as a key', async () => {
  const { client, invoke, write } = importFixture();
  const content = { ...repeatedChoices, 'SYNTHETIC-BANK-REFERENCE': 'SYNTHETIC-EXTRA-VALUE' };

  client.elicitInput.mockResolvedValueOnce({ action: 'accept', content });

  await expect(reviewMcpImport(batch, client, '/synthetic', request, invoke)).resolves.toEqual({
    error: 'import_decision_invalid',
    message: 'Choose one of the actions shown for each row.',
  });

  expect(() => financeInput(importSelectionsSchema, content)).toThrow(expect.objectContaining({ field: 'input' }));
  expect(invoke.mock.calls.map(([, command]) => command.kind)).toEqual(['prepare-import']);
  expect(write).not.toHaveBeenCalled();
});

it('exports the draft privately and collects unresolved choices and final approval when it is loaded', async () => {
  const { client, invoke, ledger, save, apply } = importFixture();
  const directory = await mkdtemp(join(tmpdir(), 'nive-import-test-'));

  save(addMatchingMovement(ledger()));
  client.getClientCapabilities.mockReturnValue({});

  try {
    const result = await reviewMcpImport(ambiguousBatch, client, directory, request, invoke);

    expect(result).toMatchObject({ status: 'exported', command: expect.stringContaining('nive apply --plan') });

    if (!('path' in result) || typeof result.path !== 'string') {
      throw new Error('expected_export');
    }

    const info = await stat(result.path);
    const contents = await readFile(result.path, 'utf8');
    const draft = readFinancePlan(JSON.parse(contents));

    expect(info.mode & 0o777).toBe(0o600);
    expect(client.elicitInput).not.toHaveBeenCalled();
    expect(invoke.mock.calls.map(([, command]) => command.kind)).toEqual(['prepare-import']);
    expect(draft).toMatchObject({
      rows: [{ candidateIds: [movementId], reason: 'possible_match' }],
      targets: [{ id: movementId, date: referenceLess.date, note: 'Synthetic matching purchase' }],
    });

    if (!('batch' in draft)) {
      throw new Error('expected_import_plan');
    }

    const output = vi.fn();
    const question = vi.fn().mockResolvedValueOnce('3').mockResolvedValueOnce('n');
    const terminal = { isTTY: true, write: output, question };

    await expect(reviewInTerminal({ kind: 'import', plan: draft }, terminal)).resolves.toBeUndefined();

    expect(ledger().imports).toEqual([]);
    expect(output.mock.calls.flat().join('')).toContain('sheet "Statement" row 17');
    expect(output.mock.calls.flat().join('')).toContain('Link 1 · 2026-10-12 · "Synthetic matching purchase"');

    question.mockResolvedValueOnce('invalid').mockResolvedValueOnce('3').mockResolvedValueOnce('y');
    const approved = await reviewInTerminal({ kind: 'import', plan: draft }, terminal);

    if (!approved) {
      throw new Error('expected_approval');
    }

    const draftDigest = await runtimeImportPlanDigest(draft);
    const selections = { group_1_row_1: 'link_1' };
    const digest = await importApprovalDigest(draftDigest, selections);

    expect(approved).toEqual({ draft, digest, selections });
    expect(output.mock.calls.flat().join('')).toContain(`Draft SHA-256 ${draftDigest}`);
    expect(output.mock.calls.flat().join('')).toContain(`Draft and selections SHA-256 ${approved.digest}`);

    await expect(apply(approved.draft, approved.digest, approved.selections)).resolves.toEqual({ status: 'applied' });

    expect(ledger().movements).toMatchObject([{ id: movementId, sources: [referenceLess.source] }]);
    expect(ledger().imports[0].rowOutcomes).toMatchObject([
      {
        sourceIdentity: { ...file, kind: 'file' },
        outcome: 'link',
        movementId,
      },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects substituted draft values, selections, and an independently finalized plan', async () => {
  const { prepare, apply, write } = importFixture();
  const draft = await prepare();
  const draftDigest = await runtimeImportPlanDigest(draft);
  const digest = await importApprovalDigest(draftDigest, repeatedChoices);
  const edited = {
    ...draft,
    batch: { ...draft.batch, groups: [{ ...draft.batch.groups[0], budgets: [] }] },
  };

  await expect(apply(edited, digest, repeatedChoices)).rejects.toThrow('plan_changed');

  await expect(apply(draft, digest, { group_1_row_1: 'skip', group_1_row_2: 'post' })).rejects.toThrow('plan_changed');

  await expect(apply(selectImportDecisions(draft, repeatedChoices), digest, repeatedChoices)).rejects.toThrow(
    'plan_changed',
  );

  expect(write).not.toHaveBeenCalled();
});

it('rejects a legacy export with instructions to prepare its embedded batch again', () => {
  const legacy = importPlanSchema.parse({ batch, baseDigest: 'b'.repeat(64), skipped: [[2]], receiptOnly: false });

  expect(() => readFinancePlan(legacy)).toThrow('import_plan_legacy');
  expect(financeFailure(new Error('import_plan_legacy')).message).toContain('embedded batch');
});

it('reports a missing account, allows incomplete rows to be skipped and rejects model-supplied approval', async () => {
  const { client, invoke, ledger } = importFixture();
  const review = (input: unknown) => reviewMcpImport(input, client, '/synthetic', request, invoke);

  await expect(review({ ...batch, approved: true })).resolves.toMatchObject({ error: 'invalid_input' });

  expect(invoke).not.toHaveBeenCalled();

  const group = { ...batch.groups[0], rows: [{ ...importRow, date: null }], budgets: [] };

  await expect(review({ ...batch, groups: [{ ...group, account: null }] })).resolves.toMatchObject({
    status: 'needs_review',
    unresolved: [{ group: 1, account: true }],
    message: expect.stringContaining('destination account'),
  });

  expect(client.elicitInput).not.toHaveBeenCalled();

  client.elicitInput.mockResolvedValueOnce({ action: 'accept', content: { group_1_row_1: 'skip' } });

  await expect(review({ ...batch, groups: [group] })).resolves.toEqual({ status: 'applied' });

  expect(ledger().movements).toEqual([]);
  expect(ledger().imports[0].rowOutcomes).toMatchObject([{ outcome: 'skip' }]);
});

it('checks the final digest and saved receipt before staleness, including after restart', async () => {
  const { ledger, save, write, prepare, apply, restart, invoke, client } = importFixture();
  const other = randomUUID();

  save(addMatchingMovement(addMatchingMovement(ledger()), other, 'Synthetic second match'));
  const draft = await prepare(ambiguousBatch);
  const approved = selectImportDecisions(draft, { group_1_row_1: 'link_1' });
  const changedTarget = selectImportDecisions(draft, { group_1_row_1: 'link_2' });
  const changedAction = selectImportDecisions(draft, { group_1_row_1: 'skip' });
  const digest = await runtimeImportPlanDigest(approved);

  await expect(apply(changedTarget, digest)).rejects.toThrow('plan_changed');

  await expect(apply(approved, digest)).resolves.toEqual({ status: 'applied' });

  const saved = ledger();

  restart();

  await expect(apply(approved, digest)).resolves.toEqual({ status: 'already_applied' });

  await expect(apply(changedTarget)).rejects.toThrow('import_conflict');

  await expect(apply(changedAction)).rejects.toThrow('import_conflict');

  const review = (input: RuntimeImportBatch) => reviewMcpImport(input, client, '/synthetic', request, invoke);

  await expect(review(ambiguousBatch)).resolves.toEqual({ status: 'already_applied' });

  const group = ambiguousBatch.groups[0];

  await expect(
    review({ ...batch, groups: [{ ...group, rows: [{ ...referenceLess, amountMinor: '726' }] }] }),
  ).resolves.toMatchObject({ error: 'import_conflict' });

  await expect(
    review({
      ...batch,
      groups: [{ ...group, rows: [{ ...referenceLess, file: { ...file, digest: 'b'.repeat(64) } }] }],
    }),
  ).resolves.toMatchObject({ error: 'import_conflict' });

  expect(client.elicitInput).not.toHaveBeenCalled();
  expect(ledger()).toEqual(saved);
  expect(write).toHaveBeenCalledOnce();

  save(editMovement(saved, movementId, { date: '2026-10-13', note: 'Synthetic revised purchase' }));
  const revised = ledger();
  const replay = await prepare({
    requestId: randomUUID(),
    groups: [{ ...group, rows: [{ ...referenceLess, note: 'Synthetic alternate extraction' }] }],
  });

  expect(replay.rows[0]).toMatchObject({
    reason: 'replay',
    recordedOutcome: { outcome: 'link', movementId },
  });

  await expect(apply(replay)).resolves.toEqual({ status: 'already_applied' });

  const finalPlanDigest = await runtimeImportPlanDigest(replay);
  const batchDigest = await importDigest(replay.batch);

  expect(ledger()).toEqual({
    ...revised,
    imports: [
      ...revised.imports,
      {
        id: replay.batch.requestId,
        digest: expect.any(String),
        finalPlanDigest,
        rowOutcomes: [
          {
            sourceIdentity: { kind: 'batch', digest: batchDigest, position: { group: 1, row: 1 } },
            outcome: 'link',
            movementId,
          },
        ],
      },
    ],
  });
  expect(write).toHaveBeenCalledTimes(2);
});

it('requests fresh review for a changed candidate or a concurrent revision conflict', async () => {
  const { ledger, save, prepare, apply, write } = importFixture();

  save(addMatchingMovement(ledger()));
  const draft = await prepare(ambiguousBatch);
  const approved = selectImportDecisions(draft, { group_1_row_1: 'link_1' });

  save(editMovement(ledger(), movementId, { date: '2026-10-13' }));

  await expect(apply(approved)).rejects.toThrow('plan_changed');

  expect(write).not.toHaveBeenCalled();

  const historical = await prepare(ambiguousBatch);

  expect(historical.rows[0]).toMatchObject({ reason: 'historical_match', allowedChoices: ['post', 'skip'] });
  const refreshed = selectImportDecisions(historical, { group_1_row_1: 'post' });

  write.mockRejectedValueOnce(new Error('sync_conflict'));

  await expect(apply(refreshed)).rejects.toThrow('sync_conflict');

  expect(ledger()).toMatchObject({ movements: [{ id: movementId }], budgets: [], imports: [] });
});

it('links invoice evidence to a bank movement posted by the same plan in a new account', async () => {
  const { ledger, prepare, apply } = importFixture();
  const account = { name: 'Synthetic card', currency: 'MXN' as const, openingMinor: '1500' };
  const invoice = {
    ...importRow,
    source: { format: 'cfdi' as const, reference: 'synthetic-invoice' },
    cfdi: { type: 'standalone' as const },
    date: '2026-10-11',
  };
  const draft = await prepare({ ...batch, groups: [{ account, rows: [invoice, importRow], budgets: [] }] });
  const postedId = draft.rowOptions[1].movementId;

  expect(draft.rows).toMatchObject([
    { reason: 'cfdi_evidence', candidateIds: [postedId] },
    { reason: 'new', decision: { action: 'post' } },
  ]);
  const approved = selectImportDecisions(draft, { group_1_row_1: 'link_1' });

  await expect(apply(approved)).resolves.toEqual({ status: 'applied' });

  expect(ledger().accounts[1]).toEqual({ ...account, id: draft.accounts[0]?.id });
  expect(ledger().movements).toMatchObject([
    {
      id: postedId,
      category: importRow.category,
      movement: { accountId: draft.accounts[0]?.id, date: importRow.date },
      sources: [importRow.source, invoice.source],
    },
  ]);
});

it('asks for post or skip when a reference is voided and prefills skip for a recorded active reference', async () => {
  const { ledger, save, prepare, apply } = importFixture();
  const group = { account: { id: accountId }, rows: [importRow], budgets: [] };
  const first = await prepare({ ...batch, groups: [group] });

  await expect(apply(first)).resolves.toEqual({ status: 'applied' });

  const earlier = ledger();
  const active = await prepare({
    requestId: randomUUID(),
    groups: [{ ...group, rows: [{ ...importRow, note: 'Synthetic overlap' }] }],
  });

  expect(active.rows[0]).toMatchObject({ reason: 'recorded_bank_reference', decision: { action: 'skip' } });

  save(voidMovement(earlier, earlier.movements[0].id));
  const voided = await prepare({
    requestId: randomUUID(),
    groups: [{ ...group, rows: [{ ...importRow, note: 'Synthetic replacement' }] }],
  });

  expect(voided.rows[0]).toMatchObject({ reason: 'voided_bank_reference', allowedChoices: ['post', 'skip'] });
  expect(voided.rows[0].decision).toBeUndefined();

  const approved = selectImportDecisions(voided, { group_1_row_1: 'post' });

  await expect(apply(approved)).resolves.toEqual({ status: 'applied' });

  expect(ledger().movements).toMatchObject([
    { voided: true, sources: [importRow.source] },
    { sources: [importRow.source] },
  ]);
});

it('offers to confirm settlement and post a standalone CFDI found only on a voided movement', async () => {
  const { ledger, save, prepare, apply, invoke, client } = importFixture();
  const source = { format: 'cfdi' as const, reference: 'SYNTHETIC-CFDI' };
  const invoice = { ...importRow, source, file, cfdi: { type: 'standalone' as const } };
  const group = { ...batch.groups[0], rows: [invoice], budgets: [] };
  const first = await prepare({ ...batch, groups: [group] });

  const selections = { group_1_row_1: 'post' };

  await expect(apply(first, undefined, selections)).resolves.toEqual({ status: 'applied' });

  const current = ledger();

  save(voidMovement(current, current.movements[0].id));
  client.elicitInput.mockResolvedValueOnce({ action: 'accept', content: selections });

  await expect(
    reviewMcpImport(
      {
        requestId: randomUUID(),
        groups: [{ ...group, rows: [{ ...invoice, file: { ...file, digest: 'b'.repeat(64) } }] }],
      },
      client,
      '/synthetic',
      request,
      invoke,
    ),
  ).resolves.toEqual({ status: 'applied' });

  expect(client.elicitInput.mock.lastCall?.[0].requestedSchema.properties.group_1_row_1.oneOf).toEqual([
    { const: 'post', title: 'Post and confirm settlement' },
    { const: 'skip', title: 'Skip' },
  ]);
  expect(ledger().movements).toMatchObject([{ voided: true, sources: [source] }, { sources: [source] }]);
});
