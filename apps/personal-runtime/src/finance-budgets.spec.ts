import {
  addAccount,
  budgetPeriodContaining,
  changePlanDigest,
  emptyLedger,
  localCalendarDate,
  nextBudgetPeriod,
  parseLedger,
  postMovement,
  setBudget,
} from '@nive/finance';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { financeFailure } from './finance-errors';
import { runFinanceTool } from './finance-mcp';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { callVault } from './vault-socket';
import type { FileVaultStorage } from './vault-storage';

const accountId = '10000000-0000-4000-8000-000000000001';
const movementId = '10000000-0000-4000-8000-000000000002';
const signal = new AbortController().signal;

function testVault() {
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

  return { head, vault };
}

it('reads an expense-only historical budget period through the CLI and MCP', async () => {
  const { vault } = testVault();
  const account = { name: 'Synthetic cash', currency: 'MXN' as const, openingMinor: '0' };
  const budget = { accountId, month: '2024-01', category: 'Books', limitMinor: '500', basisMonths: [] };
  const ledger = postMovement(
    setBudget(addAccount(emptyLedger(), accountId, account), budget),
    movementId,
    { kind: 'expense', accountId, amountMinor: '250', date: '2024-03-15', note: '' },
    'Books',
  );

  vi.spyOn(vault, 'readObject').mockResolvedValue({ value: ledger, revision: 1 });
  const month = '2024-03';
  const query = { query: 'budgets', month } as const;
  const reply = await vault.query(query);
  const invoke = vi.fn<typeof callVault>().mockImplementation(async (_directory, command) => {
    if (command.kind !== 'finance-read') {
      throw new Error('unexpected_command');
    }

    return vault.query(command.read);
  });

  expect(parseFinanceArgs(['budget', 'list', '--month', month])).toEqual({ json: false, read: query });
  expect(reply).toMatchObject({
    status: 'ok',
    data: { budgets: [{ plannedMinor: '0', carryoverMinor: '0', spentMinor: '250', availableMinor: '-250' }] },
  });
  expect(formatFinanceResult(reply, false)).toContain('Spent MXN 2.50 · Carryover MXN 0.00 · Available MXN -2.50');
  expect(JSON.parse(formatFinanceResult(reply, true))).toEqual(reply);

  await expect(runFinanceTool('nive_list_budgets', { month }, '/synthetic', signal, invoke)).resolves.toEqual(reply);
});

it('proposes over the CLI and MCP, saves only after approval and reads budget payment progress', async () => {
  const { head, vault } = testVault();
  const today = localCalendarDate();
  const next = nextBudgetPeriod(budgetPeriodContaining('monthly', today));
  const startMonth = next.start.slice(0, 7);
  const input = { currency: 'MXN', monthlyCapMinor: '500', strategy: 'avalanche', startMonth } as const;
  const funding = addAccount(emptyLedger(), movementId, {
    name: 'Synthetic funding',
    currency: 'MXN',
    openingMinor: '5000',
  });
  let ledger = addAccount(funding, accountId, {
    name: 'Synthetic loan',
    currency: 'MXN',
    openingMinor: '-1000',
    profile: { kind: 'debt', subtype: 'fixed_loan', fixedPaymentMinor: '200', paymentDay: 12, annualRateBps: 0 },
  });

  vi.spyOn(vault, 'readObject').mockImplementation(async () => ({ value: ledger, revision: 4 }));
  const write = vi.spyOn(vault, 'writeObject').mockImplementation(async (_head, value) => {
    ledger = parseLedger(value);
  });
  const invoke: typeof callVault = async (_directory, command) => {
    if (command.kind !== 'finance-read') {
      throw new Error('unexpected_command');
    }

    return vault.query(command.read);
  };
  const call = (name: string, args: unknown) => runFinanceTool(name, args, '/synthetic', signal, invoke);
  const command = parseFinanceArgs([
    'debt',
    'propose',
    '--currency',
    input.currency,
    '--monthly-cap-minor',
    input.monthlyCapMinor,
    '--strategy',
    input.strategy,
    '--start-month',
    startMonth,
    '--plan-out',
    'private.json',
  ]);

  expect(command).toMatchObject({ read: { query: 'debt-plan', ...input }, planOut: 'private.json' });
  expect(parseFinanceArgs(['debt', 'list', '--currency', 'MXN'])).toMatchObject({
    read: { query: 'debts', currency: 'MXN' },
  });

  const reply = await call('nive_propose_debt_plan', input);

  if (!('data' in reply) || !('forecast' in reply.data) || !reply.data.plan) {
    throw new Error('Expected a debt proposal');
  }

  const { plan } = reply.data;
  const digest = await changePlanDigest(plan);

  expect(formatFinanceResult(reply, false)).toContain('Estimated payoff');

  await expect(
    call('nive_propose_debt_plan', { ...input, monthlyCapMinor: 'synthetic-private-value' }),
  ).resolves.toEqual({
    error: 'invalid_input',
    field: 'monthlyCapMinor',
    message: 'Invalid input for monthlyCapMinor.',
  });

  await expect(vault.change(head, plan)).resolves.toMatchObject({ status: 'approval_required' });

  expect(write).not.toHaveBeenCalled();

  await expect(vault.change(head, plan, digest)).resolves.toMatchObject({ status: 'applied' });

  expect(write).toHaveBeenCalledWith(head, expect.objectContaining({ debtPlans: expect.any(Array), movements: [] }), 4);

  await expect(call('nive_list_budgets', { month: startMonth })).resolves.toMatchObject({
    data: { debtPayments: [{ plannedMinor: '200', paidMinor: '0', remainingMinor: '200' }] },
  });

  ledger = postMovement(ledger, crypto.randomUUID(), {
    kind: 'transfer',
    accountId: movementId,
    destinationId: accountId,
    date: next.start,
    amountMinor: '75',
    note: '',
  });

  await expect(call('nive_list_budgets', { month: startMonth })).resolves.toMatchObject({
    data: { debtPayments: [{ plannedMinor: '200', paidMinor: '75', remainingMinor: '125' }] },
  });

  await expect(vault.change(head, plan, digest)).resolves.toMatchObject({ status: 'applied' });

  expect(write).toHaveBeenCalledOnce();
  expect(financeFailure(new Error('debt_plan_stale'))).toMatchObject({ error: 'debt_plan_stale' });
});
