import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  accountAmounts,
  addAccount,
  archiveAccount,
  canonicalFinanceInput,
  changePlanDigest,
  emptyLedger,
  localCalendarDate,
  parseLedger,
  postMovement,
  setAccountProfile,
  sha256,
  type AccountProfile,
  type ChangePlan,
  type Currency,
} from '@nive/finance';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { parseFinanceArgs, readFinancePlan } from './finance-cli';
import { reviewFinanceTool, runFinanceTool } from './finance-mcp';
import { VaultAgent } from './vault-agent';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { applyReviewedVaultPlan, type VaultLedgerSession } from './vault-ledger-session';
import type { Roster } from './vault-membership';
import type { Approve } from './vault-protocol';
import { startVaultSocket, type CallPersonalVault } from './vault-socket';
import type { FileVaultStorage } from './vault-storage';

const accountId = '10000000-0000-4000-8000-000000000001';
const movementId = '10000000-0000-4000-8000-000000000002';
const requestId = '10000000-0000-4000-8000-000000000003';
const otherId = '10000000-0000-4000-8000-000000000004';
const card: AccountProfile = {
  kind: 'debt',
  subtype: 'credit_card',
  annualRateBps: 1525,
  paymentDay: 15,
  statementCutDay: 30,
  minimumPaymentMinor: '0',
  installments: [{ totalMinor: '4000', months: 2, installmentMinor: '2000', firstDueMonth: '2027-01' }],
};
const balancePlan = (balanceMinor: string): ChangePlan => ({
  requestId,
  operations: [{ kind: 'set_account_balance', accountId, balanceMinor }],
});
const parse = (...args: string[]) => parseFinanceArgs(args, () => requestId);
const balance = (...args: string[]) => parse('accounts', 'set-balance', '--account', accountId, ...args);
const profile = (...args: string[]) => parse('accounts', 'set-profile', '--account', accountId, ...args);

function fixture(currency: Currency = 'MXN') {
  const controller = new AbortController();
  const { signal } = controller;
  const today = localCalendarDate();
  const head: MembershipHead = {
    ownerId: accountId,
    key: { ...vaultLocalKey({ product: 'synthetic-example', tenantId: accountId, scopeId: otherId }), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const roster: Roster = {
    key: head.key,
    epoch: 1,
    phase: 'ready',
    membership: { ownerId: accountId, records: [] },
    devices: [],
  };
  const custody = { binding: { key: head.key }, vault: { writer: { begin: vi.fn() } } } as unknown as RuntimeCustody;
  const api = {} as VaultHttp;
  const membership = { head, records: [], roster };
  const vault = new VaultLedger({} as FileVaultStorage, custody, membership, api, signal);
  let revision = 1;
  let ledger = postMovement(
    addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency, openingMinor: '800' }),
    movementId,
    { kind: 'expense', accountId, amountMinor: '250', date: today, note: '' },
  );

  ledger = postMovement(ledger, otherId, {
    kind: 'income',
    accountId,
    amountMinor: '500',
    date: '9999-12-31',
    note: '',
  });

  vi.spyOn(vault, 'readPersonalSnapshot').mockImplementation(async () => ({ ledger, revision }));
  const put = (next: typeof ledger) => {
    ledger = next;
    revision++;
  };
  const write = vi.spyOn(vault, 'writeObject').mockImplementation(async (_head, next, expectedRevision) => {
    if (expectedRevision !== revision) {
      throw new Error('sync_conflict');
    }

    put(parseLedger(next));
  });

  const session: VaultLedgerSession = {
    api,
    custody,
    signal,
    intent: undefined,
    load: async () => ({ membership, replica: vault }),
  };
  const apply = (plan: ChangePlan, approve?: Approve) =>
    applyReviewedVaultPlan({ kind: 'apply-plan', plan }, session, approve);
  const invoke: CallPersonalVault = async (_directory, command, lifetime, onNotice) => {
    if (command.kind === 'finance-write') {
      return vault.change(head, { requestId: command.requestId, operations: [command.operation] });
    }

    if (command.kind === 'apply-plan' && !('batch' in command.plan)) {
      return apply(command.plan, async (approvalDigest, _signal, _household, financeReview) => {
        const answer = await onNotice?.({ approvalDigest, financeReview }, lifetime);

        return typeof answer === 'string' ? answer : undefined;
      });
    }

    throw new Error('unexpected_command');
  };
  const client = {
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: vi.fn().mockResolvedValue({ action: 'accept' }),
  };
  const review = (name: string, input: unknown) =>
    reviewFinanceTool(name, input, { client, directory: '/synthetic', request: { requestId: 1, signal }, invoke });

  return { apply, client, controller, head, invoke, ledger: () => ledger, put, review, signal, today, vault, write };
}

it.each(['MXN', 'USD', 'EUR', 'JPY', 'KWD'] as const)(
  'reviews and records the exact current balance in %s through MCP',
  async (currency) => {
    const { client, ledger, review, today, write } = fixture(currency);
    const balanceMinor = '-9007199254740993';
    const before = ledger();
    const input = { requestId, accountId, balanceMinor };

    await expect(review('nive_set_account_balance', input)).resolves.toMatchObject({ status: 'applied' });

    expect(client.elicitInput).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          `"Synthetic cash" (${accountId}) on ${today}: 550 → ${balanceMinor} ${currency} minor units`,
        ),
      }),
      expect.anything(),
    );
    expect(accountAmounts(ledger(), today).get(accountId)?.toString()).toBe(balanceMinor);
    expect(ledger().accounts[0].openingMinor).toBe('-9007199254740743');
    expect(ledger().movements).toEqual(before.movements);
    expect(write).toHaveBeenCalledWith(expect.anything(), expect.anything(), 1);
  },
);

it.each(['decline', 'cancel'] as const)('writes nothing when the person chooses %s', async (action) => {
  const { client, ledger, review, write } = fixture();
  const before = ledger();

  client.elicitInput.mockResolvedValueOnce({ action });

  await expect(review('nive_set_account_balance', { requestId, accountId, balanceMinor: '-10' })).resolves.toEqual({
    status: action,
  });

  expect(ledger()).toBe(before);
  expect(write).not.toHaveBeenCalled();
});

it('handles cancellation, a mismatched approval digest and a stale revision before committing', async () => {
  const plan = balancePlan('0');
  const cancelled = fixture();
  const stale = fixture();

  await expect(
    cancelled.apply(plan, async (digest) => {
      cancelled.controller.abort();

      return digest;
    }),
  ).rejects.toThrow();

  expect(cancelled.write).not.toHaveBeenCalled();

  await expect(stale.apply(plan, async () => '0'.repeat(64))).rejects.toThrow('plan_changed');

  expect(stale.write).not.toHaveBeenCalled();

  await expect(
    stale.apply(plan, async (digest) => {
      stale.put(stale.ledger());

      return digest;
    }),
  ).rejects.toThrow('sync_conflict');

  expect(stale.ledger().accounts[0].openingMinor).toBe('800');
  expect(stale.ledger().history).toBeUndefined();
});

it('uses the original receipt on retry, even after a later adjustment changes the balance', async () => {
  const { apply, ledger, today, write } = fixture();
  const approve = vi.fn<Approve>(async (digest) => digest);
  const first = balancePlan('-100');
  const next = { ...balancePlan('500'), requestId: otherId };

  await expect(apply(first, approve)).resolves.toMatchObject({ status: 'applied' });

  await expect(apply(next, approve)).resolves.toMatchObject({ status: 'applied' });

  await expect(apply(first, approve)).resolves.toMatchObject({ status: 'applied' });

  await expect(apply(balancePlan('42'), approve)).rejects.toThrow('request_conflict');

  expect(accountAmounts(ledger(), today).get(accountId)).toBe(500n);
  expect(approve).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledTimes(2);
});

it('exports a balance plan for a terminal review when the MCP client lacks forms', async () => {
  const { client, invoke, signal, write } = fixture();
  const directory = await mkdtemp(join(tmpdir(), 'nive-balance-plan-'));

  try {
    const result = await reviewFinanceTool(
      'nive_set_account_balance',
      { accountId, requestId, balanceMinor: '10' },
      {
        client: { ...client, getClientCapabilities: () => ({}) },
        directory,
        request: { requestId: 1, signal },
        invoke,
      },
    );

    expect(result).toMatchObject({ status: 'exported' });

    if (!('path' in result) || typeof result.path !== 'string') {
      throw new Error('Expected a plan file');
    }

    const contents = await readFile(result.path, 'utf8');
    const plan = readFinancePlan(JSON.parse(contents));

    expect(plan).toEqual(balancePlan('10'));

    if (process.platform !== 'win32') {
      const { mode } = await stat(result.path);

      expect(mode & 0o777).toBe(0o600);
    }

    expect(write).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('uses the ordered plan state when reviewing a balance change and requires the snapshot review', async () => {
  const { head, ledger, review, today, vault, write, client } = fixture();
  const plan: ChangePlan = {
    requestId,
    operations: [
      { kind: 'rename_account', accountId, name: 'Synthetic renamed' },
      { kind: 'void_transaction', movementId },
      ...balancePlan('200').operations,
    ],
  };

  await expect(vault.change(head, balancePlan('200'))).resolves.toMatchObject({ status: 'approval_required' });

  const digest = await changePlanDigest(plan);

  await expect(vault.change(head, plan, digest)).resolves.toMatchObject({ status: 'approval_required' });

  expect(write).not.toHaveBeenCalled();

  await expect(review('nive_apply_plan', { plan })).resolves.toMatchObject({ status: 'applied' });

  expect(client.elicitInput.mock.calls[0]?.[0]?.message).toContain(
    `"Synthetic renamed" (${accountId}) on ${today}: 800 → 200 MXN minor units`,
  );
  expect(ledger().movements[0].voided).toBe(true);
  expect(write).toHaveBeenCalledOnce();
});

it('approves the displayed listing in a mixed balance review that clears the RFC', async () => {
  const { client, review, today } = fixture();
  const plan: ChangePlan = {
    requestId,
    operations: [...balancePlan('200').operations, { kind: 'set_owner_rfc', rfc: null }],
  };

  await expect(review('nive_apply_plan', { plan })).resolves.toMatchObject({ status: 'applied' });

  const message = client.elicitInput.mock.lastCall?.[0].message;
  const [heading, details] = message?.split('\n\n') ?? [];
  const listing = details?.split('\n').slice(1);

  expect(listing).toEqual([
    `Set current balance for "Synthetic cash" (${accountId}) on ${today}: 550 → 200 MXN minor units`,
    'Clear your saved RFC.',
  ]);

  const planDigest = await changePlanDigest(plan);
  const digest = await sha256(canonicalFinanceInput({ digest: planDigest, revision: 1, today, listing }));

  expect(heading?.split('\n')).toContain(`SHA-256 ${digest}`);
});

it('reports unknown, archived and debt accounts before opening the balance review', async () => {
  const { client, ledger, put, review, today, write } = fixture();
  const input = { requestId, accountId, balanceMinor: '0' };

  await expect(review('nive_set_account_balance', { ...input, accountId: otherId })).resolves.toMatchObject({
    error: 'account_missing',
  });

  const before = ledger();

  put(archiveAccount(before, accountId, today));

  await expect(review('nive_set_account_balance', input)).resolves.toMatchObject({ error: 'account_archived' });

  put(setAccountProfile(before, accountId, card, today));

  await expect(review('nive_set_account_balance', input)).resolves.toMatchObject({ error: 'account_debt' });

  expect(client.elicitInput).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it('applies the dedicated rename tool under the existing daily policy', async () => {
  const { ledger, invoke, signal, write } = fixture();
  const input = { requestId, accountId, name: 'Synthetic renamed' };
  const rename = () => runFinanceTool('nive_rename_account', input, '/synthetic', signal, invoke);

  await expect(rename()).resolves.toMatchObject({ status: 'applied' });

  await expect(rename()).resolves.toMatchObject({ status: 'applied' });

  expect(ledger().accounts[0].name).toBe(input.name);
  expect(write).toHaveBeenCalledOnce();
});

it.each([
  {
    tool: 'nive_set_account_profile',
    input: { accountId, profile: card },
    expected: { accounts: [{ profile: card }] },
  },
  { tool: 'nive_archive_account', input: { accountId }, expected: { accounts: [{ archived: true }] } },
  {
    tool: 'nive_void_transaction',
    input: { movementId },
    expected: { movements: expect.arrayContaining([expect.objectContaining({ id: movementId, voided: true })]) },
  },
])('honors approval and retries for $tool', async ({ tool, input, expected }) => {
  const { client, ledger, review, write } = fixture();
  const command = () => review(tool, { requestId, ...input });

  client.elicitInput.mockResolvedValueOnce({ action: 'decline' });

  await expect(command()).resolves.toMatchObject({ status: 'decline' });

  expect(write).not.toHaveBeenCalled();
  expect(ledger().history).toBeUndefined();

  await expect(command()).resolves.toMatchObject({ status: 'applied' });

  await expect(command()).resolves.toMatchObject({ status: 'applied' });

  expect(ledger()).toMatchObject(expected);
  expect(ledger().accounts[0].openingMinor).toBe('800');
  expect(write).toHaveBeenCalledOnce();
});

it('parses signed balances, complete debt profiles and clearing a profile from CLI arguments', () => {
  const loan = { kind: 'debt', subtype: 'fixed_loan', annualRateBps: 125, paymentDay: 4, fixedPaymentMinor: '750' };

  expect(balance('--balance-minor=-2500', '--plan-out', 'private.json')).toMatchObject({
    plan: balancePlan('-2500'),
    planOut: 'private.json',
  });
  expect(balance('--balance-minor=0', '--request-id', otherId)).toMatchObject({
    plan: { ...balancePlan('0'), requestId: otherId },
  });

  for (const value of [card, loan, null]) {
    expect(profile('--profile', JSON.stringify(value))).toMatchObject({
      plan: { requestId, operations: [{ kind: 'set_account_profile', accountId, profile: value }] },
    });
  }

  expect(() => balance('--balance-minor=2.50')).toThrow('invalid_input');
  expect(() => balance('--balance-minor=-0')).toThrow('invalid_input');
  expect(() => balance('--balance-minor=10', '--date=2026-01-01')).toThrow('invalid_input');
  expect(() => profile('--profile', 'bad JSON')).toThrow('invalid_input');
  expect(() => profile('--profile', JSON.stringify({ ...loan, fixedPaymentMinor: '-1' }))).toThrow('invalid_input');
});

it('passes the vault balance preview through the socket for MCP approval', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-mcp-balance-'));
  const reviewDigest = 'a'.repeat(64);
  const financeReview = ['Set current balance for "Synthetic cash" on 2026-12-20: 550 → -100 MXN minor units'];
  const arguments_ = { accountId, requestId, balanceMinor: '-100' };
  const invoke = vi
    .spyOn(VaultAgent.prototype, 'invoke')
    .mockImplementation(async (command, _, __, signal, options) => {
      expect(command).toEqual({
        kind: 'apply-plan',
        plan: { requestId, operations: [{ kind: 'set_account_balance', accountId, balanceMinor: '-100' }] },
      });

      await expect(options?.approve?.(reviewDigest, signal, undefined, financeReview)).resolves.toBe(reviewDigest);

      return { status: 'applied', data: { results: [{ accountId }] } };
    });
  const stop = await startVaultSocket(directory, 'https://nive.example.test');
  const client = new Client(
    { name: 'nive-balance-test', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory },
    stderr: 'pipe',
  });
  const elicit = vi.fn(({ params }: { params: { message: string } }) => {
    expect(params.message).toContain(reviewDigest);
    expect(params.message).toContain(financeReview[0]);

    return { action: 'accept' as const };
  });

  client.setRequestHandler(ElicitRequestSchema, elicit);

  try {
    await client.connect(transport);

    await expect(client.callTool({ name: 'nive_set_account_balance', arguments: arguments_ })).resolves.toMatchObject({
      structuredContent: { status: 'applied', data: { results: [{ accountId }] } },
    });

    expect(elicit).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledOnce();
  } finally {
    invoke.mockRestore();
    stop();

    await client.close();

    await rm(directory, { recursive: true, force: true });
  }
});
