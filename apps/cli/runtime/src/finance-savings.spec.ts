import {
  addAccount,
  changePlanDigest,
  emptyLedger,
  parseLedger,
  recordValuation,
  type ChangePlan,
} from '@nive/finance';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { reviewMcpChanges } from './bootstrap-mcp';
import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { runFinanceTool } from './finance-mcp';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { callVault } from './vault-socket';
import type { FileVaultStorage } from './vault-storage';

const accountId = '10000000-0000-4000-8000-000000000001';
const movementId = '10000000-0000-4000-8000-000000000002';
const requestId = '10000000-0000-4000-8000-000000000003';
const parse = (...args: string[]) => parseFinanceArgs(args, () => requestId);
const signal = new AbortController().signal;

function savingsVault() {
  const savingsId = crypto.randomUUID();
  const head: MembershipHead = {
    ownerId: accountId,
    key: {
      ...vaultLocalKey({ product: 'synthetic-example', tenantId: accountId, scopeId: movementId }),
      generation: 1,
    },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const custody = { binding: { key: head.key }, vault: { writer: { begin: vi.fn() } } } as unknown as RuntimeCustody;
  const vault = new VaultLedger({} as FileVaultStorage, custody, { head, records: [] }, {} as VaultHttp, signal);
  let stored = addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '1000' });

  stored = addAccount(stored, savingsId, {
    name: 'Synthetic savings',
    currency: 'MXN',
    openingMinor: '0',
    profile: { kind: 'savings' },
  });

  vi.spyOn(vault, 'readObject').mockImplementation(async () => ({ value: stored, revision: 1 }));
  const write = vi.spyOn(vault, 'writeObject').mockImplementation(async (_head, ledger) => {
    stored = parseLedger(ledger);
  });

  return {
    head,
    vault,
    savingsId,
    write,
    correct: (valuation: Parameters<typeof recordValuation>[1]) => {
      stored = recordValuation(stored, valuation);
    },
  };
}

it('reviews valuation and goal writes and reads goal attribution through the runtime protocol', async () => {
  const { head, vault, savingsId, write } = savingsVault();
  const goalId = crypto.randomUUID();
  const valuation = { accountId: savingsId, date: '2026-09-01', valueMinor: '500' };
  const goal = {
    accountId: savingsId,
    name: 'Synthetic goal',
    currency: 'MXN',
    startDate: '2026-09-01',
    targetDate: '2026-12-01',
    targetMinor: '1500',
  } as const;
  const valued: ChangePlan = {
    requestId,
    operations: [{ kind: 'record_valuation', valuation, expectedPreviousMinor: null }],
  };
  const created: ChangePlan = { requestId: crypto.randomUUID(), operations: [{ kind: 'add_goal', goalId, goal }] };

  const invoke = vi.fn<typeof callVault>().mockImplementation(async (_directory, command) => {
    if (command.kind === 'finance-read') {
      return vault.query(command.read);
    }

    if (command.kind === 'finance-write') {
      return vault.change(head, { requestId: command.requestId, operations: [command.operation] });
    }

    throw new Error('Unexpected command');
  });
  const call = (name: string, input: unknown) => runFinanceTool(name, input, '/synthetic', signal, invoke);

  await expect(call('nive_record_valuation', { requestId, valuation })).resolves.toMatchObject({
    status: 'approval_required',
  });

  await expect(call('nive_add_goal', { requestId: created.requestId, goal })).resolves.toMatchObject({
    status: 'approval_required',
  });

  expect(write).not.toHaveBeenCalled();

  const valuationDigest = await changePlanDigest(valued);

  await vault.change(head, valued, valuationDigest);

  const digest = await changePlanDigest(created);

  await expect(vault.change(head, created, digest)).resolves.toEqual({
    status: 'applied',
    data: { results: [{ goalId }] },
  });

  await expect(vault.change(head, created, digest)).resolves.toMatchObject({ status: 'applied' });

  expect(write).toHaveBeenCalledTimes(2);

  const movement = {
    kind: 'transfer',
    accountId,
    destinationId: savingsId,
    date: '2026-09-02',
    amountMinor: '300',
    note: '',
    goalId,
  };

  await expect(call('nive_add_transaction', { requestId: crypto.randomUUID(), movement })).resolves.toMatchObject({
    status: 'applied',
  });

  await expect(call('nive_list_transactions', { kind: 'transfer' })).resolves.toMatchObject({
    data: { transactions: [{ movement: { goalId } }] },
  });

  const reply = await vault.query({ query: 'accounts' });

  expect(reply).toMatchObject({
    data: {
      accounts: [
        expect.anything(),
        { savings: { valuations: [valuation], latestReturn: null, goals: [{ id: goalId, progressMinor: '300' }] } },
      ],
    },
  });
  expect(formatFinanceResult(reply, false)).toContain('Goal Synthetic goal');

  await expect(call('nive_list_accounts', { asOf: valuation.date })).resolves.toMatchObject({
    data: { accounts: [expect.anything(), { savings: { goals: [{ progressMinor: '0' }] } }] },
  });

  await expect(call('nive_list_goals', { asOf: movement.date, currency: 'MXN' })).resolves.toMatchObject({
    status: 'ok',
    data: { asOf: movement.date, goals: [{ id: goalId, progressMinor: '300' }] },
  });

  await expect(
    call('nive_propose_goal_contributions', { currency: 'MXN', startMonth: '2099-01', monthlyFloorMinor: 'private' }),
  ).resolves.toEqual({
    error: 'invalid_input',
    field: 'monthlyFloorMinor',
    message: 'Invalid input for monthlyFloorMinor.',
  });

  await expect(
    call('nive_add_transaction', {
      requestId: crypto.randomUUID(),
      movement: { ...movement, goalId: crypto.randomUUID() },
    }),
  ).resolves.toEqual({
    error: 'goal_transfer_invalid',
    message: 'Choose a goal for one of the transfer accounts in the transfer currency.',
  });

  await expect(
    call('nive_add_transaction', {
      requestId: crypto.randomUUID(),
      movement: { ...movement, goalId: 'Synthetic value' },
    }),
  ).resolves.toEqual({
    error: 'invalid_input',
    field: 'movement.goalId',
    message: 'Invalid input for movement.goalId.',
  });
});

it.each([null, '0'])(
  'binds the prior value %s in MCP review and checks exact retries before staleness',
  async (expected) => {
    const { head, vault, savingsId, write, correct } = savingsVault();
    const valuation = { accountId: savingsId, date: '2026-09-01', valueMinor: '100' };

    if (expected !== null) {
      correct({ ...valuation, valueMinor: expected });
    }

    const invoke = vi.fn<typeof callVault>().mockImplementation(async (_directory, command) => {
      if (command.kind === 'finance-write') {
        return vault.change(head, { requestId: command.requestId, operations: [command.operation] });
      }

      if (command.kind === 'apply-plan' && !('batch' in command.plan)) {
        const digest = await changePlanDigest(command.plan);

        return vault.change(head, command.plan, digest);
      }

      throw new Error('Unexpected command');
    });
    const prepare = (id: string, value = valuation) =>
      runFinanceTool('nive_record_valuation', { requestId: id, valuation: value }, '/synthetic', signal, invoke);
    const prepared = await prepare(requestId);
    const plan = {
      requestId,
      operations: [{ kind: 'record_valuation', valuation, expectedPreviousMinor: expected }],
    } satisfies ChangePlan;

    expect(prepared).toMatchObject({ status: 'approval_required', plan });

    const client = {
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
      elicitInput: vi.fn(async ({ message }: { message: string }) => {
        expect(message).toContain(`Expected previous value (minor units): ${expected ?? 'none for this date'}`);

        correct({ ...valuation, valueMinor: '200' });

        return { action: 'accept' as const };
      }),
    };

    await expect(
      reviewMcpChanges({ plan }, client, '/synthetic', { requestId, signal }, invoke),
    ).resolves.toMatchObject({
      error: 'valuation_stale',
    });

    expect(client.elicitInput).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();

    const fresh = {
      ...plan,
      operations: [{ kind: 'record_valuation', valuation, expectedPreviousMinor: '200' }],
    } satisfies ChangePlan;
    const digest = await changePlanDigest(fresh);

    await expect(vault.change(head, fresh, digest)).resolves.toMatchObject({ status: 'applied' });

    correct({ ...valuation, valueMinor: '400' });

    await expect(vault.change(head, fresh, digest)).resolves.toMatchObject({ status: 'applied' });

    await expect(prepare(requestId)).resolves.toMatchObject({ status: 'applied' });

    await expect(prepare(requestId, { ...valuation, valueMinor: '300' })).resolves.toMatchObject({
      error: 'request_conflict',
    });

    await expect(vault.query({ query: 'accounts' })).resolves.toMatchObject({
      data: { accounts: [expect.anything(), { savings: { valuations: [{ ...valuation, valueMinor: '400' }] } }] },
    });

    expect(write).toHaveBeenCalledTimes(1);
  },
);

it('parses CLI valuation and goal commands and attaches or clears a goal on transfers', () => {
  const destination = crypto.randomUUID();
  const goalId = crypto.randomUUID();
  const date = '2026-09-01';
  const tx = [
    'tx',
    'add',
    '--kind',
    'transfer',
    '--account',
    accountId,
    '--destination',
    destination,
    '--amount-minor',
    '100',
    '--date',
    date,
    '--goal',
    goalId,
  ];

  expect(
    parse('accounts', 'record-valuation', '--account', destination, '--date', date, '--value-minor', '500'),
  ).toMatchObject({
    plan: {
      operations: [{ kind: 'record_valuation', valuation: { accountId: destination, date, valueMinor: '500' } }],
    },
  });
  expect(
    parse(
      'accounts',
      'add-goal',
      '--account',
      destination,
      '--name',
      'Synthetic goal',
      '--currency',
      'MXN',
      '--target-minor',
      '1000',
      '--start-date',
      date,
      '--target-date',
      '2026-09-30',
      '--plan-out',
      'goal.json',
    ),
  ).toMatchObject({
    planOut: 'goal.json',
    plan: { operations: [{ kind: 'add_goal', goal: { accountId: destination, targetMinor: '1000' } }] },
  });
  expect(parse(...tx)).toMatchObject({ plan: { operations: [{ movement: { goalId } }] } });
  expect(parse('tx', 'edit', '--id', movementId, '--clear-goal')).toMatchObject({
    plan: { operations: [{ changes: { goalId: null } }] },
  });
  expect(() => parse('tx', 'edit', '--id', movementId, '--clear-goal', '--goal', goalId)).toThrow('invalid_input');
});

it('parses goal contribution proposal and list options', () => {
  expect(parse('goals', 'list', '--currency', 'MXN', '--as-of', '2026-10-01')).toMatchObject({
    read: { query: 'goals', currency: 'MXN', asOf: '2026-10-01' },
  });
  expect(
    parse(
      'goals',
      'propose',
      '--currency',
      'MXN',
      '--start-month',
      '2026-11',
      '--monthly-floor-minor',
      '500',
      '--plan-out',
      'goal.json',
    ),
  ).toMatchObject({
    read: { query: 'goal-contributions', currency: 'MXN', startMonth: '2026-11', monthlyFloorMinor: '500' },
    planOut: 'goal.json',
  });
});
