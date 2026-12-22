import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  addAccount,
  budgetPeriodContaining,
  carryoverExplanation,
  changePlanDigest,
  emptyLedger,
  ledgerSchema,
  localCalendarDate,
  parseLedger,
  personalLedgerObjectId,
  postMovement,
  proposeCarryovers,
  setBudget,
  type ChangePlan,
} from '@nive/finance';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { WebCryptoCipher } from '@visomi-stack/web-frontend-db';
import { expect, it, vi } from 'vitest';

import { reviewMcpChanges } from './bootstrap-mcp';
import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { readPlanForApply, writeExportedPlan } from './exported-plan';
import { McpSession } from './mcp-session';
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

it('round-trips a v2 ledger near the encrypted object limit and rejects the next oversized write', async () => {
  const cipher = new WebCryptoCipher(crypto);
  const key = await cipher.importDataKey(new Uint8Array(32));
  const domain = { ...vaultLocalKey({ tenantId: accountId, scopeId: movementId }), generation: 1 };
  const context = {
    key: domain,
    target: domain.scope,
    objectId: personalLedgerObjectId,
    revision: 2,
    schemaVersion: 1,
    kind: 'record' as const,
    previousCheckpoint: null,
  };
  const ledger = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic card',
    openingMinor: '-200',
    currency: 'MXN',
    profile: {
      kind: 'debt',
      subtype: 'credit_card',
      annualRateBps: 0,
      paymentDay: 12,
      statementCutDay: 23,
      minimumPaymentMinor: '100',
    },
  });
  const profile = ledger.accounts[0].profile!;

  if (profile.kind !== 'debt' || profile.subtype !== 'credit_card') {
    throw new Error('Expected a credit-card fixture');
  }

  const installment = { totalMinor: '200', months: 2, installmentMinor: '100', firstDueMonth: '2027-01' };

  profile.installments = [];
  const ceiling = 1_048_576;
  const baseSize = Buffer.byteLength(JSON.stringify(ledger));
  const rowSize = Buffer.byteLength(JSON.stringify(installment)) + 1;
  const count = Math.floor((ceiling - baseSize + 1) / rowSize);
  const encode = () => new TextEncoder().encode(JSON.stringify(parseLedger(ledger)));

  profile.installments = Array.from({ length: count }, () => installment);
  const payload = encode();
  const envelope = await cipher.seal(key, context, payload);
  const plaintext = await cipher.open(key, context, envelope);
  const reopened = parseLedger(JSON.parse(new TextDecoder().decode(plaintext)));

  expect(reopened.version).toBe(2);
  expect(reopened.accounts[0].profile).toHaveProperty('installments.length', count);
  expect(envelope.context.schemaVersion).toBe(1);

  profile.installments.push(installment);

  await expect(cipher.seal(key, context, encode())).rejects.toMatchObject({ code: 'quota-exceeded' });
});

it('preserves a household link, writes one no-op receipt, and rejects request ID reuse', async () => {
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

  const householdLink = {
    kind: 'expense' as const,
    tenantId: crypto.randomUUID(),
    scopeId: crypto.randomUUID(),
    entryId: crypto.randomUUID(),
  };

  stored.movements[0] = { ...stored.movements[0], householdLink };

  const read = vi.spyOn(vault, 'readObject').mockImplementation(async () => ({ value: stored, revision: 1 }));

  read.mockResolvedValueOnce({ value: { ...stored, version: 1 }, revision: 1 });
  const write = vi.spyOn(vault, 'writeObject');

  write.mockImplementation(async (_head, ledger) => {
    stored = ledgerSchema.parse(ledger);
  });

  const noOp: ChangePlan = { requestId, operations: [{ kind: 'add_transaction', movementId, movement }] };
  const digest = await changePlanDigest(noOp);
  const result = { status: 'applied', data: { results: [{ movementId }] } };

  await expect(vault.change(head, noOp, digest)).resolves.toEqual(result);

  expect(stored.history).toEqual([{ requestId, digest, results: [{ movementId }] }]);
  expect(stored.movements).toHaveLength(1);
  expect(stored.movements[0].householdLink).toEqual(householdLink);
  expect(write).toHaveBeenCalledWith(head, expect.objectContaining({ version: 1 }), 1);

  await expect(vault.change(head, noOp, digest)).resolves.toEqual(result);

  await expect(vault.change(head, plan)).rejects.toThrow('request_conflict');

  expect(write).toHaveBeenCalledOnce();

  const profile = {
    kind: 'debt',
    subtype: 'fixed_loan',
    fixedPaymentMinor: '200',
    paymentDay: 15,
    annualRateBps: 1234,
  } as const;
  const register: ChangePlan = {
    requestId: crypto.randomUUID(),
    operations: [{ kind: 'set_account_profile', accountId, profile }],
  };

  await expect(vault.change(head, register)).resolves.toMatchObject({ status: 'approval_required' });

  expect(write).toHaveBeenCalledOnce();
  const registrationDigest = await changePlanDigest(register);

  await expect(vault.change(head, register, registrationDigest)).resolves.toMatchObject({
    status: 'applied',
  });

  expect(stored).toMatchObject({ version: 2, accounts: [{ id: accountId, profile }] });

  const reply = await vault.query({ query: 'accounts' });
  const invoke = vi.fn<typeof callVault>().mockResolvedValue(reply);

  expect(reply).toMatchObject({ data: { accounts: [{ profile, balanceMinor: '-100' }] } });
  expect(formatFinanceResult(reply, false)).toContain('Fixed-payment loan · MXN 2.00 per month');

  await expect(runFinanceTool('nive_list_accounts', {}, '/synthetic', signal, invoke)).resolves.toEqual(reply);

  read.mockResolvedValueOnce({ value: { version: 3 }, revision: 3 });
  const failure = await vault.query({ query: 'accounts' }).catch(financeFailure);

  expect(failure).toMatchObject({
    error: 'ledger_upgrade_required',
    message: expect.stringMatching(/update.*runtime/i),
  });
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

  vi.spyOn(vault, 'readObject').mockResolvedValue({ value: ledger, revision: 1 });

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
      expect(JSON.parse(text)).toEqual({ niveExportedPlan: 1, plan });
    }

    expect(client.elicitInput).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('marks imported text and gates normally immediate writes in the same MCP session', async () => {
  const session = new McpSession();
  const head: MembershipHead = {
    ownerId: accountId,
    key: { ...vaultLocalKey({ tenantId: accountId, scopeId: movementId }), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const initial = addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });
  const ledger = postMovement(initial, movementId, {
    kind: 'expense',
    accountId,
    amountMinor: '50',
    date: '2026-12-01',
    note: 'Synthetic imported merchant',
  });
  const custody = {
    binding: { key: head.key, ownerId: accountId },
    vault: { writer: { begin: vi.fn() } },
  } as unknown as RuntimeCustody;
  const vault = new VaultLedger({} as FileVaultStorage, custody, { head, records: [] }, {} as VaultHttp, signal);

  vi.spyOn(vault, 'readObject').mockResolvedValue({ value: ledger, revision: 1 });

  const save = vi.spyOn(vault, 'writeObject').mockResolvedValue(undefined);
  const change: ChangePlan = {
    requestId,
    operations: [{ kind: 'categorize_transaction', movementId, category: 'Synthetic category' }],
  };
  const read = session.run(signal, () => vault.query({ query: 'transactions', filters: {} }));
  const write = session.run(signal, (requireApproval) => vault.change(head, change, undefined, requireApproval));

  await expect(read).resolves.toMatchObject({
    untrusted: { provenance: 'possibly-imported-file', paths: ['/data/transactions/0/movement/note'] },
  });

  await expect(write).resolves.toMatchObject({ status: 'approval_required', plan: change });

  expect(save).not.toHaveBeenCalled();

  const digest = await changePlanDigest(change);

  await expect(vault.change(head, change, digest)).resolves.toMatchObject({ status: 'applied' });

  expect(save).toHaveBeenCalledOnce();

  await expect(new McpSession().run(signal, async (requiresApproval) => ({ requiresApproval }))).resolves.toEqual({
    requiresApproval: false,
  });
});

it('deletes an applied plaintext export and keeps copies for retry after decline', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-plaintext-plan-unit-'));
  const path = join(directory, 'custom-plan.json');

  try {
    await writeExportedPlan(path, JSON.stringify(plan));

    const file = await readPlanForApply(path, directory);

    expect(file.value).toEqual(plan);

    await file.complete('declined');

    await expect(stat(path)).resolves.toBeDefined();

    await file.complete('already_applied');

    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
