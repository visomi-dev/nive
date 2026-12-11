import { randomUUID } from 'node:crypto';

import { addAccount, importDigest, voidMovement } from '@nive/finance';
import { expect, it } from 'vitest';

import { reviewMcpImport } from './bootstrap-mcp';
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

  const compact = { id: replay.batch.requestId, digest: expect.stringMatching(/^[a-f0-9]{64}$/) };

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

  expect(ledger().imports).toEqual([legacy, { ...compact, id: legacyReplay.batch.requestId }]);
  expect(write).toHaveBeenCalledTimes(3);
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

it('creates a new destination for replayed rows once per batch', async () => {
  const { ledger, prepare, apply } = importFixture();
  const group = { ...batch.groups[0], rows: [{ ...importRow, file }], budgets: [] };
  const initial = await prepare({ ...batch, groups: [group] });

  await expect(apply(initial)).resolves.toEqual({ status: 'applied' });

  const account = { name: 'Synthetic empty account', currency: 'MXN' as const, openingMinor: '0' };
  const groups = [{ ...group, account }];
  const replay = await prepare({ requestId: randomUUID(), groups });

  expect(replay.rows[0].reason).toBe('replay');

  await expect(apply(replay)).resolves.toEqual({ status: 'applied' });

  expect(ledger().accounts[1]).toEqual({ ...account, id: replay.accounts[0]?.id });

  const duplicate = await prepare({ requestId: randomUUID(), groups });

  await expect(apply(duplicate)).resolves.toEqual({ status: 'already_applied' });

  expect(ledger().accounts).toHaveLength(2);
  expect(ledger().movements).toHaveLength(1);
});
