import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  addAccount,
  budgetPeriodContaining,
  carryoverExplanation,
  changePlanDigest,
  emptyLedger,
  importDigest,
  importInput,
  importPlanDigest,
  importPlanSchema,
  localCalendarDate,
  postMovement,
  proposeCarryovers,
  setBudget,
  stageVaultImport,
  type ChangePlan,
  type Ledger,
} from '@nive/finance';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { reviewMcpChanges, reviewMcpImport } from './bootstrap-mcp';
import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { financeFailure } from './finance-errors';
import { runFinanceTool } from './finance-mcp';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { approveReviewedPlan, type callVault } from './vault-socket';
import type { FileVaultStorage } from './vault-storage';

const accountId = '10000000-0000-4000-8000-000000000001';
const movementId = '10000000-0000-4000-8000-000000000002';
const requestId = '10000000-0000-4000-8000-000000000003';
const parse = (...args: string[]) => parseFinanceArgs(args, () => requestId);
const signal = new AbortController().signal;
const request = { requestId: 4, signal };
const changes = { amountMinor: '1200' };
const plan: ChangePlan = { requestId, operations: [{ kind: 'edit_transaction', movementId, changes }] };

it('writes a no-op plan receipt once and rejects a different plan with the same request ID', async () => {
  const head: MembershipHead = {
    ownerId: accountId,
    key: { ...vaultLocalKey({ tenantId: accountId, scopeId: movementId }), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const custody = { binding: { key: head.key }, vault: { writer: { begin: vi.fn() } } } as unknown as RuntimeCustody;
  const vault = new VaultLedger({} as FileVaultStorage, custody, { head, records: [] }, {} as VaultHttp, signal);
  const account = { name: 'Synthetic account', currency: 'MXN' as const, openingMinor: '0' };
  const movement = { kind: 'expense' as const, accountId, amountMinor: '100', date: '2026-12-01', note: 'Synthetic' };
  let stored = postMovement(addAccount(emptyLedger(), accountId, account), movementId, movement);

  vi.spyOn(vault, 'read').mockImplementation(async () => stored);
  const write = vi.spyOn(
    vault as unknown as { write: (head: MembershipHead, ledger: Ledger) => Promise<void> },
    'write',
  );

  write.mockImplementation(async (_head, ledger) => {
    stored = ledger;
  });

  const noOp: ChangePlan = { requestId, operations: [{ kind: 'add_transaction', movementId, movement }] };
  const digest = await changePlanDigest(noOp);
  const result = { status: 'applied', data: { results: [{ movementId }] } };

  await expect(vault.change(head, noOp, digest)).resolves.toEqual(result);

  expect(stored.history).toEqual([{ requestId, digest, results: [{ movementId }] }]);
  expect(stored.movements).toHaveLength(1);

  await expect(vault.change(head, noOp, digest)).resolves.toEqual(result);

  await expect(vault.change(head, plan)).rejects.toThrow('request_conflict');

  expect(write).toHaveBeenCalledOnce();
});

it('parses defaults, filters, exact amounts, exports and multi-month budgets', () => {
  expect(parse('accounts')).toMatchObject({ json: false, read: { query: 'accounts' } });
  expect(parse('accounts', 'list', '--as-of', '2026-12-01')).toMatchObject({ read: { asOf: '2026-12-01' } });
  expect(
    parse(
      'tx',
      'list',
      '--account',
      accountId,
      '--month',
      '2026-12',
      '--category',
      'Books',
      '--kind',
      'expense',
      '--json',
    ),
  ).toMatchObject({
    json: true,
    read: { query: 'transactions', filters: { accountId, month: '2026-12', category: 'Books', kind: 'expense' } },
  });
  expect(
    parse('tx', 'add', '--account', accountId, '--amount-minor', '725', '--date', '2026-12-01', '--kind', 'expense'),
  ).toMatchObject({
    plan: {
      requestId,
      operations: [{ kind: 'add_transaction', movement: { accountId, amountMinor: '725', note: '' } }],
    },
  });
  expect(parse('tx', 'categorize', '--id', movementId, '--clear')).toMatchObject({
    plan: { operations: [{ kind: 'categorize_transaction', category: null }] },
  });
  expect(parse('tx', 'void', '--id', movementId, '--plan-out', 'synthetic.json')).toMatchObject({
    planOut: 'synthetic.json',
  });
  expect(
    parse(
      'budget',
      'set',
      '--account',
      accountId,
      '--category',
      'Books',
      '--limit-minor',
      '10000',
      '--month',
      '2026-12',
      '--month',
      '2027-01',
      '--basis-month',
      '2026-11',
    ),
  ).toMatchObject({
    plan: {
      operations: [
        { kind: 'set_budget', budget: { month: '2026-12', basisMonths: ['2026-11'] } },
        { kind: 'set_budget', budget: { month: '2027-01', basisMonths: ['2026-11'] } },
      ],
    },
  });
  expect(parse('apply', '--plan', 'synthetic.json')).toMatchObject({ path: 'synthetic.json' });
  expect(parse('import', '--batch', 'batch.json', '--plan-out', 'review.json')).toEqual({
    json: false,
    batchPath: 'batch.json',
    planOut: 'review.json',
  });
});

it('routes period budget commands and reviews the exact carryover calculation before applying', async () => {
  const budget = {
    accountId,
    periodKind: 'weekly' as const,
    periodStart: '2026-12-07',
    category: 'Books',
    limitMinor: '750',
    basisMonths: [],
  };
  const ledger = setBudget(
    addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }),
    budget,
  );
  const proposals = await proposeCarryovers(ledger, '2026-12-14');
  const reviewedPlan: ChangePlan = { requestId, operations: [{ kind: 'apply_carryover', proposal: proposals[0] }] };
  const result = {
    status: 'ok' as const,
    data: {
      proposals: proposals.map((line) => ({ ...line, explanation: carryoverExplanation(line) })),
      plan: reviewedPlan,
    },
  };
  const invoke = vi.fn<typeof callVault>().mockResolvedValue(result);
  const client = {
    getClientCapabilities: vi.fn().mockReturnValue({ elicitation: { form: {} } }),
    elicitInput: vi.fn().mockResolvedValue({ action: 'decline' }),
  };

  expect(parse('budget', 'list', '--period-kind', 'weekly', '--date', '2026-12-07')).toMatchObject({
    read: { query: 'budgets', periodKind: 'weekly', date: '2026-12-07' },
  });
  expect(
    parse(
      'budget',
      'set',
      '--account',
      accountId,
      '--period-kind',
      'weekly',
      '--period-start',
      '2026-12-07',
      '--category',
      'Books',
      '--limit-minor',
      '750',
    ),
  ).toMatchObject({ plan: { operations: [{ kind: 'set_budget', budget }] } });
  expect(parse('budget', 'carryover', '--plan-out', 'synthetic.json')).toMatchObject({
    read: { query: 'carryovers' },
    planOut: 'synthetic.json',
  });

  await expect(runFinanceTool('nive_propose_carryovers', {}, '/synthetic', signal, invoke)).resolves.toEqual(result);

  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    '/synthetic',
    { kind: 'finance-read', read: { query: 'carryovers' } },
    signal,
  );
  const explanation = 'planned MXN 7.50 plus incoming carryover MXN 0.00 minus spent MXN 0.00 equals MXN 7.50';

  expect(formatFinanceResult(result, false)).toContain(explanation);
  invoke.mockClear();

  await expect(reviewMcpChanges({ plan: reviewedPlan }, client, '/synthetic', request, invoke)).resolves.toEqual({
    status: 'decline',
  });

  expect(client.elicitInput.mock.lastCall?.[0]).toMatchObject({ message: expect.stringContaining(explanation) });
  expect(invoke).not.toHaveBeenCalled();
});

it('reads the same Today summary in the vault, CLI output and MCP without an approval callback', async () => {
  const head: MembershipHead = {
    ownerId: accountId,
    key: { ...vaultLocalKey({ tenantId: accountId, scopeId: movementId }), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const custody = { binding: { key: head.key }, vault: { writer: { begin: vi.fn() } } } as unknown as RuntimeCustody;
  const vault = new VaultLedger({} as FileVaultStorage, custody, { head, records: [] }, {} as VaultHttp, signal);
  const date = localCalendarDate(new Date());
  const period = budgetPeriodContaining('monthly', date);
  const account = { name: 'Synthetic cash', currency: 'MXN' as const, openingMinor: '1000' };
  const ledger = setBudget(
    postMovement(
      addAccount(emptyLedger(), accountId, account),
      movementId,
      { kind: 'expense', accountId, amountMinor: '250', date, note: 'Synthetic books' },
      'Books',
    ),
    { accountId, month: date.slice(0, 7), category: 'Books', limitMinor: '200', basisMonths: [] },
  );

  vi.spyOn(vault, 'read').mockResolvedValue(ledger);

  const query = { query: 'daily-summary' } as const;
  const reply = await vault.query(query);
  const invoke = vi.fn<typeof callVault>().mockResolvedValue(reply);

  expect(parse('summary', '--today', '--json')).toEqual({ json: true, read: query });
  expect(parse('summary', '--month', '2026-02')).toMatchObject({ read: { query: 'summary', month: '2026-02' } });
  expect(() => parse('summary', '--today', '--month', '2026-02')).toThrow(expect.objectContaining({ field: 'month' }));
  expect(reply).toMatchObject({
    status: 'ok',
    data: {
      dailySummary: {
        balances: [{ currency: 'MXN', balanceMinor: '750' }],
        available: [{ periods: [period], availableMinor: '0', overspentMinor: '50' }],
        pending: 0,
        recent: [{ id: movementId, note: 'Synthetic books' }],
      },
    },
  });
  expect(formatFinanceResult(reply, false)).toContain('Over budget by MXN 0.50');
  expect(formatFinanceResult(reply, false)).toContain('expense · Synthetic books · MXN 2.50 · Synthetic cash · Books');
  expect(JSON.parse(formatFinanceResult(reply, true))).toEqual(reply);

  await expect(runFinanceTool('nive_daily_summary', {}, '/synthetic', signal, invoke)).resolves.toEqual(reply);

  expect(invoke).toHaveBeenCalledExactlyOnceWith('/synthetic', { kind: 'finance-read', read: query }, signal);
});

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
  let ledger = addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });
  const client = {
    getClientCapabilities: vi.fn().mockReturnValue({ elicitation: { form: {} } }),
    elicitInput: vi.fn().mockResolvedValue({ action: 'decline' }),
  };
  const invoke = vi.fn<typeof callVault>(async (_directory, command, _signal, approve) => {
    if (command.kind === 'prepare-import') {
      const prepared = await stageVaultImport(ledger, command.batch, randomUUID);

      return prepared.status === 'prepared' ? { status: 'prepared', plan: prepared.plan } : prepared;
    }

    if (command.kind !== 'apply-plan' || !('batch' in command.plan)) {
      throw new Error('unexpected_command');
    }

    const digest = await importPlanDigest(command.plan);
    const approval = await approve?.({ approvalDigest: digest });

    expect(approval).toBe(digest);

    await expect(approve?.({ approvalDigest: '0'.repeat(64) })).rejects.toThrow('plan_changed');

    const applied = await stageVaultImport(ledger, command.plan.batch, randomUUID);

    if (applied.status !== 'prepared') {
      throw new Error('unexpected_import_status');
    }

    const appliedDigest = await importPlanDigest(applied.plan);

    expect(appliedDigest).toBe(digest);
    ledger = applied.ledger;

    return { status: applied.plan.receiptOnly ? 'already_applied' : 'applied' };
  });

  return { client, invoke, ledger: () => ledger };
}

it('requires form approval for imports and skips duplicate rows in an atomic batch', async () => {
  const { client, invoke, ledger } = importFixture();
  const review = () => reviewMcpImport(batch, client, '/synthetic', request, invoke);

  await expect(review()).resolves.toEqual({ status: 'decline' });

  expect(invoke.mock.calls.map(([, command]) => command.kind)).toEqual(['prepare-import']);
  expect(ledger()).toMatchObject({ movements: [], budgets: [], imports: [] });

  client.elicitInput.mockResolvedValue({ action: 'accept' });

  await expect(review()).resolves.toEqual({ status: 'applied' });

  expect(client.elicitInput.mock.lastCall?.[0]).toMatchObject({
    mode: 'form',
    message: expect.stringMatching(/Post 1 rows, skip 1 duplicates[\s\S]*SHA-256 [a-f0-9]{64}[\s\S]*Skip duplicate/),
  });
  expect(ledger().movements).toHaveLength(1);
  expect(ledger().movements[0].sources).toEqual([importRow.source]);
  expect(ledger().budgets).toEqual([{ ...batch.groups[0].budgets[0], accountId }]);
  const digest = await importDigest(batch);

  expect(ledger().imports).toEqual([{ id: requestId, digest }]);
});

it('exports the prepared import privately when the client has no form support', async () => {
  const { client, invoke, ledger } = importFixture();
  const directory = await mkdtemp(join(tmpdir(), 'nive-import-test-'));

  client.getClientCapabilities.mockReturnValue({});

  try {
    const result = await reviewMcpImport(batch, client, directory, request, invoke);

    expect(result).toMatchObject({ status: 'exported', command: expect.stringContaining('nive apply --plan') });

    if (!('path' in result) || typeof result.path !== 'string') {
      throw new Error('expected_export');
    }

    const file = await stat(result.path);
    const contents = await readFile(result.path, 'utf8');

    expect(file.mode & 0o777).toBe(0o600);
    expect(importPlanSchema.parse(JSON.parse(contents))).toMatchObject({
      batch,
      skipped: [[2]],
      receiptOnly: false,
    });
    expect(client.elicitInput).not.toHaveBeenCalled();
    expect(invoke.mock.calls.map(([, command]) => command.kind)).toEqual(['prepare-import']);
    expect(ledger().imports).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('returns recorded imports on retry and rejects a changed digest for either recorded request ID', async () => {
  const { client, invoke, ledger } = importFixture();
  const review = (input: unknown) => reviewMcpImport(input, client, '/synthetic', request, invoke);

  client.elicitInput.mockResolvedValue({ action: 'accept' });

  await expect(review(batch)).resolves.toEqual({ status: 'applied' });

  const saved = ledger();

  await expect(review(batch)).resolves.toEqual({ status: 'already_applied' });

  expect(ledger()).toBe(saved);
  expect(client.elicitInput).toHaveBeenCalledTimes(1);

  const alias = { ...batch, requestId: crypto.randomUUID() };

  await expect(review(alias)).resolves.toEqual({ status: 'already_applied' });

  expect(ledger().movements).toEqual(saved.movements);
  expect(ledger().imports).toHaveLength(2);

  for (const id of [batch.requestId, alias.requestId]) {
    const changed = {
      requestId: id,
      groups: [{ ...batch.groups[0], rows: [{ ...importRow, amountMinor: '726' }] }],
    };

    await expect(review(changed)).resolves.toMatchObject({ error: 'import_conflict' });
  }

  expect(client.elicitInput).toHaveBeenCalledTimes(2);
});

it('reports unresolved rows before review and rejects model-supplied approval', async () => {
  const { client, invoke, ledger } = importFixture();
  const review = (input: unknown) => reviewMcpImport(input, client, '/synthetic', request, invoke);

  await expect(review({ ...batch, approved: true })).resolves.toMatchObject({ error: 'invalid_input' });

  expect(invoke).not.toHaveBeenCalled();

  const rows = [
    { ...importRow, needsReview: true },
    { ...importRow, date: null },
    { ...importRow, category: null },
    importRow,
  ];

  await expect(review({ ...batch, groups: [{ ...batch.groups[0], account: null, rows }] })).resolves.toEqual({
    status: 'needs_review',
    unresolved: [{ group: 1, account: true, rows: [1, 2, 3] }],
  });

  expect(client.elicitInput).not.toHaveBeenCalled();
  expect(ledger()).toMatchObject({ movements: [], budgets: [], imports: [] });
});

it('reports the invalid field and preserves the JSON success shape', () => {
  expect(() => parse('tx', 'list', '--month', '2026-13')).toThrow(expect.objectContaining({ field: 'filters.month' }));
  expect(() => parse('tx', 'void', '--id', 'invalid')).toThrow(
    expect.objectContaining({ field: 'operation.movementId' }),
  );
  expect(() => parse('summary', '--account', accountId)).toThrow(expect.objectContaining({ field: 'account' }));

  const data = {
    accounts: [
      { id: accountId, name: 'Synthetic cash', currency: 'MXN' as const, openingMinor: '10000', balanceMinor: '9275' },
    ],
  };

  expect(formatFinanceResult({ status: 'ok', data }, false)).toBe(`${accountId} · Synthetic cash · MXN 92.75`);
  expect(formatFinanceResult({ status: 'ok', data }, true)).toMatchInlineSnapshot(
    '"{"status":"ok","data":{"accounts":[{"id":"10000000-0000-4000-8000-000000000001","name":"Synthetic cash","currency":"MXN","openingMinor":"10000","balanceMinor":"9275"}]}}"',
  );
  expect(formatFinanceResult({ status: 'applied', data: { results: [{ movementId }] } }, true)).toMatchInlineSnapshot(
    '"{"status":"applied","data":{"results":[{"movementId":"10000000-0000-4000-8000-000000000002"}]}}"',
  );
});

it('calls the socket directly for daily MCP tools and forwards requests that need approval', async () => {
  const invoke = vi.fn().mockResolvedValue({ status: 'applied', data: { results: [{ accountId }] } });
  const account = { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' };

  await expect(
    runFinanceTool('nive_add_account', { account, requestId }, '/synthetic', signal, invoke),
  ).resolves.toMatchObject({ status: 'applied', data: { results: [{ accountId }] } });

  expect(invoke).toHaveBeenCalledWith(
    '/synthetic',
    { kind: 'finance-write', requestId, operation: { kind: 'add_account', account } },
    signal,
  );

  invoke.mockResolvedValue({ status: 'approval_required', summary: 'Edit transaction × 1' });

  await expect(
    runFinanceTool('nive_edit_transaction', { requestId, movementId, changes }, '/synthetic', signal, invoke),
  ).resolves.toMatchObject({
    status: 'approval_required',
    summary: 'Edit transaction × 1',
    message: expect.stringContaining('nive_apply_plan'),
  });

  invoke.mockClear();

  await expect(
    runFinanceTool(
      'nive_edit_transaction',
      { requestId, movementId, changes, approved: true },
      '/synthetic',
      signal,
      invoke,
    ),
  ).resolves.toMatchObject({ error: 'invalid_input' });

  expect(invoke).not.toHaveBeenCalled();
  expect(financeFailure(new Error('account_archived'))).toMatchObject({ error: 'account_archived' });
});

it('accepts a sensitive plan only after real MCP elicitation and checks the socket digest', async () => {
  const apply = vi.fn().mockResolvedValue({ status: 'applied', data: { results: [{ movementId }] } });
  const client = {
    getClientCapabilities: vi.fn().mockReturnValue({ elicitation: { form: {} } }),
    elicitInput: vi.fn().mockResolvedValue({ action: 'decline' }),
  };

  await expect(reviewMcpChanges({ plan, approved: true }, client, '/synthetic', request, apply)).resolves.toMatchObject(
    { error: 'invalid_input' },
  );

  expect(client.elicitInput).not.toHaveBeenCalled();

  await expect(reviewMcpChanges({ plan }, client, '/synthetic', request, apply)).resolves.toEqual({
    status: 'decline',
  });

  expect(apply).not.toHaveBeenCalled();

  client.elicitInput.mockResolvedValue({ action: 'accept', content: {} });

  await expect(reviewMcpChanges({ plan }, client, '/synthetic', request, apply)).resolves.toMatchObject({
    status: 'applied',
  });

  const digest = await changePlanDigest(plan);

  expect(client.elicitInput).toHaveBeenLastCalledWith(
    expect.objectContaining({ mode: 'form', message: expect.stringContaining(digest) }),
    expect.objectContaining({ relatedRequestId: request.requestId }),
  );
  expect(apply).toHaveBeenCalledExactlyOnceWith(
    '/synthetic',
    { kind: 'apply-plan', plan },
    signal,
    expect.any(Function),
  );

  await expect(apply.mock.calls[0][3]({ approvalDigest: digest })).resolves.toBe(digest);

  expect(() => approveReviewedPlan({ approvalDigest: '0'.repeat(64) }, digest)).toThrow('plan_changed');
});

it('exports a private terminal plan when an MCP client lacks form elicitation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-finance-test-'));
  const apply = vi.fn();
  const client = { getClientCapabilities: vi.fn().mockReturnValue({ elicitation: { url: {} } }), elicitInput: vi.fn() };

  try {
    const result = await reviewMcpChanges({ plan }, client, directory, request, apply);

    expect(result).toMatchObject({
      status: 'exported',
      summary: 'Edit transaction × 1',
      command: expect.stringContaining('nive apply --plan'),
    });

    if ('path' in result && typeof result.path === 'string') {
      const file = await stat(result.path);
      const text = await readFile(result.path, 'utf8');

      expect(file.mode & 0o777).toBe(0o600);
      expect(JSON.parse(text)).toEqual(plan);
    }

    expect(client.elicitInput).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
