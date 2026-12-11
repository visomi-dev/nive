import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  addAccount,
  editMovement,
  emptyLedger,
  importDigest,
  importInput,
  importPlanSchema,
  ledgerSchema,
  postMovement,
  sha256,
  voidMovement,
  type Ledger,
} from '@nive/finance';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { reviewMcpImport } from './bootstrap-mcp';
import { readFinancePlan } from './finance-cli';
import { financeFailure } from './finance-errors';
import { financePlanDigest } from './finance-protocol';
import {
  importApprovalDigest,
  runtimeImportPlanDigest,
  selectImportDecisions,
  type ImportSelections,
  type RuntimeImportBatch,
  type RuntimeImportPlan,
} from './import-plan';
import { reviewInTerminal } from './terminal';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { type callVault } from './vault-socket';
import type { FileVaultStorage } from './vault-storage';

const accountId = '10000000-0000-4000-8000-000000000001';
const movementId = '10000000-0000-4000-8000-000000000002';
const requestId = '10000000-0000-4000-8000-000000000003';
const signal = new AbortController().signal;
const request = { requestId: 4, signal };

const importRow = {
  source: { format: 'csv' as const, row: 2, reference: 'synthetic-1' },
  kind: 'expense' as const,
  date: '2026-10-12',
  currency: 'MXN' as const,
  amountMinor: '725',
  note: 'Synthetic books',
  category: 'Books',
  needsReview: false,
};

const batch = importInput.parse({
  requestId,
  groups: [
    {
      account: { id: accountId },
      rows: [importRow, { ...importRow, source: { ...importRow.source, row: 3 } }],
      budgets: [{ month: '2026-11', category: 'Books', limitMinor: '1000', basisMonths: ['2026-10'] }],
    },
  ],
});

function importFixture() {
  const head: MembershipHead = {
    ownerId: accountId,
    key: { ...vaultLocalKey({ tenantId: accountId, scopeId: movementId }), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const custody = { binding: { key: head.key }, vault: { writer: { begin: vi.fn() } } } as unknown as RuntimeCustody;
  let stored = JSON.stringify(
    addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }),
  );
  let revision = 1;
  const ledger = () => ledgerSchema.parse(JSON.parse(stored));
  const save = (next: Ledger) => {
    stored = JSON.stringify(next);
    revision++;
  };
  const write = vi.fn(async (_head: MembershipHead, next: unknown, expectedRevision?: number) => {
    expect(expectedRevision).toBe(revision);
    save(ledgerSchema.parse(next));
  });
  const restart = () => {
    const vault = new VaultLedger({} as FileVaultStorage, custody, { head, records: [] }, {} as VaultHttp, signal);

    vi.spyOn(vault, 'readObject').mockImplementation(async () => ({ value: JSON.parse(stored) as unknown, revision }));
    vi.spyOn(vault, 'writeObject').mockImplementation(write);

    return vault;
  };
  let vault = restart();
  const client = {
    getClientCapabilities: vi.fn().mockReturnValue({ elicitation: { form: {} } }),
    elicitInput: vi.fn().mockResolvedValue({ action: 'decline' }),
  };
  const receivedApproval = vi.fn<(digest: string) => void>();
  const invoke = vi.fn<typeof callVault>(async (_directory, command, _signal, approve) => {
    if (command.kind === 'prepare-import') {
      return vault.prepareImport(command.batch);
    }

    if (command.kind !== 'apply-plan' || !('batch' in command.plan)) {
      throw new Error('unexpected_command');
    }

    const digest = await financePlanDigest(command.plan, command.importSelections);
    const approval = await approve?.({ approvalDigest: digest });

    expect(approval).toBe(digest);
    receivedApproval(digest);

    await expect(approve?.({ approvalDigest: '0'.repeat(64) })).rejects.toThrow('plan_changed');

    return vault.applyImport(head, command.plan, digest, command.importSelections);
  });
  const prepare = async (input: RuntimeImportBatch = batch) => {
    const result = await vault.prepareImport(input);

    if (result.status !== 'prepared') {
      throw new Error('expected_draft');
    }

    return result.plan;
  };

  return {
    client,
    invoke,
    receivedApproval,
    ledger,
    save,
    write,
    prepare,
    restart: () => {
      vault = restart();
    },
    apply: async (plan: RuntimeImportPlan, digest?: string, selections?: ImportSelections) => {
      const planDigest = await financePlanDigest(plan, selections);

      return vault.applyImport(head, plan, digest ?? planDigest, selections);
    },
  };
}

const repeatedChoices = { group_1_row_1: 'post', group_1_row_2: 'skip' };
const file = { digest: 'a'.repeat(64), position: { sheet: 'Statement', row: 17 } };
const referenceLess = {
  ...importRow,
  source: { format: 'xlsx' as const },
  file,
};
const ambiguousBatch = {
  ...batch,
  groups: [{ ...batch.groups[0], rows: [referenceLess], budgets: [] }],
};
const addMatchingMovement = (ledger: Ledger, id = movementId, note = 'Synthetic matching purchase') =>
  postMovement(ledger, id, {
    accountId,
    note,
    kind: referenceLess.kind,
    date: referenceLess.date,
    amountMinor: referenceLess.amountMinor,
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
    expect(output.mock.calls.flat().join('')).toContain('sheet Statement row 17');
    expect(output.mock.calls.flat().join('')).toContain('Link 1 · 2026-10-12 · Synthetic matching purchase');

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

  expect(ledger()).toEqual(revised);
  expect(write).toHaveBeenCalledOnce();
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

it('honors legacy receipts and saved skips when file metadata is added or omitted', async () => {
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

  expect(ledger()).toEqual(before);
  expect(write).toHaveBeenCalledOnce();

  const batchDigest = await importDigest(withoutFile);
  const legacy = { id: randomUUID(), digest: batchDigest };

  save({ ...before, imports: [legacy] });

  for (const id of [legacy.id, randomUUID()]) {
    await expect(
      reviewMcpImport({ ...ambiguousBatch, requestId: id }, client, '/synthetic', request, invoke),
    ).resolves.toEqual({
      status: 'already_applied',
    });
  }

  expect(client.elicitInput).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledOnce();
});

it('links invoice evidence to a bank movement posted by the same plan in a new account', async () => {
  const { ledger, prepare, apply } = importFixture();
  const account = { name: 'Synthetic card', currency: 'MXN' as const, openingMinor: '1500' };
  const invoice = {
    ...importRow,
    source: { format: 'cfdi' as const, reference: 'synthetic-invoice' },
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
  const invoice = { ...importRow, source, file };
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
