import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { addAccount, importDigest, voidMovement } from '@nive/finance';
import { expect, it } from 'vitest';

import { reviewMcpImport } from './bootstrap-mcp';
import { readFinancePlan } from './finance-cli';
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
  request,
} from './finance-import.fixture';
import { importReview, runtimeImportPlanDigest, type RuntimeImportBatch } from './import-plan';

it('reserves request IDs for replays of saved file outcomes and legacy receipts', async () => {
  const { ledger, save, prepare, apply, invoke, client, write } = importFixture();
  const { file: _file, ...row } = referenceLess;
  const group = { ...ambiguousBatch.groups[0], rows: [row] };
  const withoutFile = { ...ambiguousBatch, groups: [group] };

  save(addMatchingMovement(ledger()));
  const draft = await prepare(ambiguousBatch);
  const selections = { group_1_row_1: 'skip' };

  await expect(apply(draft, undefined, selections)).resolves.toEqual({ status: 'applied' });

  save(voidMovement(ledger(), movementId));
  const before = ledger();
  const replay = await prepare({ ...withoutFile, requestId: randomUUID() });

  expect(replay.rows[0]).toMatchObject({ reason: 'replay', recordedOutcome: { outcome: 'skip' } });

  await expect(apply(replay)).resolves.toEqual({ status: 'already_applied' });

  await expect(reviewMcpImport(withoutFile, client, '/synthetic', request, invoke)).resolves.toEqual({
    status: 'already_applied',
  });

  const finalPlanDigest = await runtimeImportPlanDigest(replay);
  const compact = {
    id: replay.batch.requestId,
    digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    finalPlanDigest,
  };

  expect(ledger()).toEqual({ ...before, imports: [...before.imports, compact] });

  await expect(apply(replay)).resolves.toEqual({ status: 'already_applied' });

  await expect(
    reviewMcpImport({ ...withoutFile, requestId: compact.id }, client, '/synthetic', request, invoke),
  ).resolves.toEqual({ status: 'already_applied' });

  const changed = {
    ...withoutFile,
    requestId: compact.id,
    groups: [{ ...group, rows: [{ ...row, amountMinor: '726' }] }],
  };

  await expect(reviewMcpImport(changed, client, '/synthetic', request, invoke)).resolves.toMatchObject({
    error: 'import_conflict',
  });

  await expect(apply({ ...replay, batch: changed })).rejects.toThrow('import_conflict');

  expect(write).toHaveBeenCalledTimes(2);

  const batchDigest = await importDigest(withoutFile);
  const legacy = { id: randomUUID(), digest: batchDigest };

  save({ ...before, imports: [legacy] });

  await expect(
    reviewMcpImport({ ...ambiguousBatch, requestId: legacy.id }, client, '/synthetic', request, invoke),
  ).resolves.toEqual({ status: 'already_applied' });

  expect(client.elicitInput).not.toHaveBeenCalled();

  const legacyReplay = await prepare({ ...ambiguousBatch, requestId: randomUUID() });

  await expect(apply(legacyReplay)).resolves.toEqual({ status: 'already_applied' });

  const legacyPlanDigest = await runtimeImportPlanDigest(legacyReplay);

  expect(ledger().imports).toEqual([
    legacy,
    { ...compact, id: legacyReplay.batch.requestId, finalPlanDigest: legacyPlanDigest },
  ]);
  expect(write).toHaveBeenCalledTimes(3);
});

it('records a file alias when retrying a saved Skip under the same request ID', async () => {
  const { ledger, save, prepare, apply, client, invoke, write } = importFixture();
  const { file: _file, ...row } = referenceLess;
  const group = { ...ambiguousBatch.groups[0], rows: [row] };

  save(addMatchingMovement(ledger()));
  const draft = await prepare({ ...ambiguousBatch, groups: [group] });

  await expect(apply(draft, undefined, { group_1_row_1: 'skip' })).resolves.toEqual({ status: 'applied' });

  const retry = () => reviewMcpImport(ambiguousBatch, client, '/synthetic', request, invoke);

  await expect(retry()).resolves.toEqual({ status: 'already_applied' });

  expect(ledger().imports[1].rowOutcomes).toEqual([{ sourceIdentity: { kind: 'file', ...file }, outcome: 'skip' }]);

  await expect(retry()).resolves.toEqual({ status: 'already_applied' });

  expect(write).toHaveBeenCalledTimes(2);
  expect(client.elicitInput).not.toHaveBeenCalled();

  save(voidMovement(ledger(), movementId));
  const extracted = await prepare({
    requestId: randomUUID(),
    groups: [{ ...group, rows: [{ ...referenceLess, note: 'Synthetic updated extraction' }] }],
  });

  expect(extracted.rows[0]).toMatchObject({ reason: 'replay', recordedOutcome: { outcome: 'skip' } });
  expect(extracted.rows[0].decision).toBeUndefined();
});

it('recognizes a re-extracted Skip without file metadata after an approved replay', async () => {
  const { ledger, save, prepare, apply } = importFixture();

  save(addMatchingMovement(ledger()));
  const draft = await prepare(ambiguousBatch);

  await expect(apply(draft, undefined, { group_1_row_1: 'skip' })).resolves.toEqual({ status: 'applied' });

  save(voidMovement(ledger(), movementId));
  const group = ambiguousBatch.groups[0];
  const { file: _file, ...row } = referenceLess;
  const extracted = { ...row, note: 'Synthetic updated extraction' };
  const replay = await prepare({
    requestId: randomUUID(),
    groups: [{ ...group, rows: [{ ...extracted, file }] }],
  });

  await expect(apply(replay)).resolves.toEqual({ status: 'already_applied' });

  const withoutFile = { requestId: randomUUID(), groups: [{ ...group, rows: [extracted] }] };
  const digest = await importDigest(withoutFile);

  expect(ledger().imports[1].rowOutcomes).toEqual([
    { sourceIdentity: { kind: 'batch', digest, position: { group: 1, row: 1 } }, outcome: 'skip' },
  ]);

  const replayWithoutFile = await prepare(withoutFile);

  expect(replayWithoutFile.rows[0]).toMatchObject({ reason: 'replay', recordedOutcome: { outcome: 'skip' } });
  expect(replayWithoutFile.rows[0].decision).toBeUndefined();
});

it('rejects approving Post from an older export after reserving its request ID for a replay', async () => {
  const { client, invoke, ledger, save, prepare, apply, write } = importFixture();
  const directory = await mkdtemp(join(tmpdir(), 'nive-import-replay-test-'));

  try {
    save(addMatchingMovement(ledger()));
    const exported = await reviewMcpImport({ ...ambiguousBatch, exportPlan: true }, client, directory, request, invoke);

    if (!('path' in exported) || typeof exported.path !== 'string') {
      throw new Error('expected_export');
    }

    const other = await prepare({ ...ambiguousBatch, requestId: randomUUID() });

    await expect(apply(other, undefined, { group_1_row_1: 'skip' })).resolves.toEqual({ status: 'applied' });

    const replay = await prepare(ambiguousBatch);

    await expect(apply(replay)).resolves.toEqual({ status: 'already_applied' });

    const finalPlanDigest = await runtimeImportPlanDigest(replay);

    expect(ledger().imports[1]).toEqual({
      id: ambiguousBatch.requestId,
      digest: expect.any(String),
      finalPlanDigest,
    });

    const contents = await readFile(exported.path, 'utf8');
    const previous = readFinancePlan(JSON.parse(contents));

    if (!('batch' in previous)) {
      throw new Error('expected_import_plan');
    }

    expect(previous.rows[0].reason).toBe('possible_match');
    expect(previous.rows[0].decision).toBeUndefined();

    await expect(apply(previous, undefined, { group_1_row_1: 'post' })).rejects.toThrow('import_conflict');

    expect(ledger().movements).toHaveLength(1);
    expect(write).toHaveBeenCalledTimes(2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('saves only missing file aliases for batch outcomes and replays them after re-extraction', async () => {
  const { ledger, save, prepare, apply } = importFixture();
  const { file: _file, ...row } = referenceLess;
  const otherFile = { ...file, position: { ...file.position, row: 18 } };
  const group = { ...ambiguousBatch.groups[0], rows: [referenceLess, row] };
  const original = { ...ambiguousBatch, groups: [group] };

  save(addMatchingMovement(ledger()));
  const draft = await prepare(original);

  await expect(apply(draft, undefined, { group_1_row_1: 'skip', group_1_row_2: 'skip' })).resolves.toEqual({
    status: 'applied',
  });

  const withFiles = {
    requestId: randomUUID(),
    groups: [{ ...group, rows: [referenceLess, { ...row, file: otherFile }] }],
  };
  const replay = await prepare(withFiles);

  expect(replay.rows.map(({ reason }) => reason)).toEqual(['replay', 'replay']);

  await expect(apply(replay)).resolves.toEqual({ status: 'already_applied' });

  expect(ledger().imports[1].rowOutcomes).toEqual([
    { sourceIdentity: { ...otherFile, kind: 'file' }, outcome: 'skip' },
  ]);

  save(voidMovement(ledger(), movementId));
  const extractedRow = { ...row, file: otherFile, note: 'Synthetic updated extraction' };
  const extracted = await prepare({ requestId: randomUUID(), groups: [{ ...group, rows: [extractedRow] }] });

  expect(extracted.rows[0]).toMatchObject({ reason: 'replay', recordedOutcome: { outcome: 'skip' } });

  await expect(apply(extracted)).resolves.toEqual({ status: 'already_applied' });

  const separateFile = await prepare({
    requestId: randomUUID(),
    groups: [{ ...group, rows: [{ ...extractedRow, file: { ...otherFile, digest: 'c'.repeat(64) } }] }],
  });

  expect(separateFile.rows[0]).toMatchObject({ reason: 'new', decision: { action: 'post' } });
});

it.each([false, true])('applies new budgets from replayed rows (mixed batch: %s)', async (mixed) => {
  const { ledger, save, prepare, apply } = importFixture();
  const group = { ...batch.groups[0], rows: [{ ...importRow, file }], budgets: [] };
  const initial = await prepare({ ...batch, groups: [group] });

  await expect(apply(initial)).resolves.toEqual({ status: 'applied' });

  const budget = batch.groups[0].budgets[0];
  const groups = [{ ...group, budgets: [budget] }];

  if (mixed) {
    const other = randomUUID();

    save(addAccount(ledger(), other, { name: 'Synthetic savings', currency: 'MXN', openingMinor: '0' }));
    groups.push({
      ...group,
      account: { id: other },
      rows: [{ ...importRow, file: { ...file, digest: 'b'.repeat(64) } }],
    });
  }

  const replay = await prepare({ requestId: randomUUID(), groups });

  expect(replay.rows[0].reason).toBe('replay');

  await expect(apply(replay)).resolves.toEqual({ status: 'applied' });

  expect(ledger().budgets).toEqual([{ ...budget, accountId }]);
  expect(ledger().movements).toHaveLength(mixed ? 2 : 1);
});

it('blocks another new destination after an import created one for replayed rows', async () => {
  const { ledger, prepare, apply, invoke, write } = importFixture();
  const group = { ...batch.groups[0], rows: [{ ...importRow, file }], budgets: [] };
  const initial = await prepare({ ...batch, groups: [group] });

  await expect(apply(initial)).resolves.toEqual({ status: 'applied' });

  const account = { name: 'Synthetic empty account', currency: 'MXN' as const, openingMinor: '0' };
  const groups = [{ ...group, account }];
  const replay = await prepare({ requestId: randomUUID(), groups });

  expect(replay.rows[0].reason).toBe('replay');

  await expect(apply(replay)).resolves.toEqual({ status: 'applied' });

  expect(ledger().accounts[1]).toEqual({ ...account, id: replay.accounts[0]?.id });

  write.mockClear();

  await expect(
    invoke('/synthetic', { kind: 'prepare-import', batch: { requestId: randomUUID(), groups } }, request.signal),
  ).resolves.toMatchObject({
    status: 'needs_review',
    message: expect.stringContaining('Choose “Synthetic empty account”'),
  });

  await expect(apply(replay)).resolves.toEqual({ status: 'already_applied' });

  expect(write).not.toHaveBeenCalled();
  expect(ledger().accounts).toHaveLength(2);
  expect(ledger().movements).toHaveLength(1);
});

function worksheetImportGroup(sheet: string, name: string) {
  return {
    account: { name, currency: 'MXN', openingMinor: '0' },
    rows: [
      {
        ...importRow,
        source: { ...importRow.source, format: 'xlsx', sheet },
        file: { digest: file.digest, position: { sheet, row: 2 } },
      },
    ],
    budgets: [],
  } satisfies RuntimeImportBatch['groups'][number];
}

it('allows separate accounts for worksheets of one workbook and names the account on a worksheet retry', async () => {
  const { ledger, prepare, apply, invoke, write } = importFixture();
  const checking = worksheetImportGroup('Checking', 'Synthetic checking import');
  const savings = worksheetImportGroup('Savings', 'Synthetic savings import');

  for (const destination of [checking, savings]) {
    const plan = await prepare({ requestId: randomUUID(), groups: [destination] });

    expect(plan.rows[0]).toMatchObject({ reason: 'new', decision: { action: 'post' } });

    await expect(apply(plan)).resolves.toEqual({ status: 'applied' });

    expect(ledger().movements.at(-1)?.movement.accountId).toBe(plan.accounts[0]?.id);
  }

  const before = ledger();

  expect(before.accounts.slice(1).map(({ name }) => name)).toEqual([checking.account.name, savings.account.name]);
  expect(before.version).toBe(2);
  write.mockClear();

  const retry = worksheetImportGroup('Savings', 'Another synthetic account');

  await expect(
    invoke(
      '/synthetic',
      { kind: 'prepare-import', batch: { requestId: randomUUID(), groups: [retry] } },
      request.signal,
    ),
  ).resolves.toMatchObject({
    status: 'needs_review',
    message:
      'You already created an account with this import. Choose “Synthetic savings import” and review the plan again.',
  });

  expect(write).not.toHaveBeenCalled();
  expect(ledger()).toEqual(before);
});

it('settles deferred complements into the selected account and keeps the new budget', async () => {
  const { ledger, save, prepare, apply } = importFixture();
  const invoice = randomUUID();
  const payment = randomUUID();
  const account = { name: 'Synthetic import account', currency: 'MXN', openingMinor: '1500' } as const;
  const pending = {
    ...importRow,
    source: { format: 'cfdi', reference: invoice },
    cfdi: { type: 'pending' },
  } as const;
  const groups: RuntimeImportBatch['groups'] = [
    {
      account,
      budgets: batch.groups[0].budgets,
      rows: [
        { ...referenceLess, file },
        {
          ...importRow,
          kind: null,
          source: { format: 'cfdi', row: 1, reference: payment },
          cfdi: { type: 'payment', allocations: [{ invoice, currency: 'MXN', amountMinor: importRow.amountMinor }] },
        },
      ],
    },
  ];
  const initial = await prepare({ requestId: randomUUID(), groups });

  await expect(apply(initial, undefined, { group_1_row_2: 'skip' })).resolves.toEqual({ status: 'applied' });

  expect(
    ledger()
      .imports.at(-1)
      ?.rowOutcomes?.map(({ outcome }) => outcome),
  ).toEqual(['post', 'deferred']);
  expect(ledger().accounts).toHaveLength(2);
  expect(ledger().accounts[1]).toMatchObject(account);

  const registration = await prepare({
    requestId: randomUUID(),
    groups: [{ account: { id: accountId }, budgets: [], rows: [pending] }],
  });

  await expect(apply(registration, undefined, { group_1_row_1: 'post' })).resolves.toEqual({ status: 'applied' });

  const current = ledger();

  save({ ...current, budgets: current.budgets.map((line) => ({ ...line, limitMinor: '2000' })) });
  const before = ledger();
  const newBudget = { ...groups[0].budgets[0], month: '2026-12' };
  const retryGroups = [{ ...groups[0], account: { id: before.accounts[1].id }, budgets: [newBudget] }];
  const retry = await prepare({ requestId: randomUUID(), groups: retryGroups });

  expect(retry.rows.map(({ reason }) => reason)).toEqual(['replay', 'cfdi_payment']);
  expect(importReview(retry).summary).toContain('Create 0 accounts · Set 1 budgets');

  await expect(apply(retry)).resolves.toEqual({ status: 'applied' });

  const after = ledger();

  expect(after.accounts).toEqual(before.accounts);
  expect(after.movements).toEqual(before.movements);
  expect(after.budgets).toEqual([...before.budgets, expect.objectContaining(newBudget)]);
  expect(after.pendingCfdi).toMatchObject([
    { uuid: invoice, accountId, payments: [{ uuid: payment, amountMinor: importRow.amountMinor }] },
  ]);

  const replay = await prepare({ requestId: randomUUID(), groups: retryGroups });

  await expect(apply(replay)).resolves.toEqual({ status: 'already_applied' });

  expect(ledger().pendingCfdi).toEqual(after.pendingCfdi);
});
