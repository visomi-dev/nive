import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { changePlanDigest, type ChangePlan } from '@nive/finance';
import { expect, it, vi } from 'vitest';

import { reviewMcpChanges } from './bootstrap-mcp';
import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { financeFailure } from './finance-errors';
import { runFinanceTool } from './finance-mcp';
import { approveReviewedPlan } from './vault-socket';

const accountId = '10000000-0000-4000-8000-000000000001';
const movementId = '10000000-0000-4000-8000-000000000002';
const requestId = '10000000-0000-4000-8000-000000000003';
const parse = (...args: string[]) => parseFinanceArgs(args, () => requestId);
const signal = new AbortController().signal;
const request = { requestId: 4, signal };
const changes = { amountMinor: '1200' };
const plan: ChangePlan = { requestId, operations: [{ kind: 'edit_transaction', movementId, changes }] };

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
