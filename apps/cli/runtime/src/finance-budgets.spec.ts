import {
  addAccount,
  applyChangePlan,
  budgetPeriodContaining,
  changePlanDigest,
  emptyLedger,
  localCalendarDate,
  nextBudgetPeriod,
  parseLedger,
  postMovement,
  setBudget,
} from '@nive/finance';
import { maxVaultPlaintextBytes, vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { reviewMcpChanges } from './bootstrap-mcp';
import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { financeFailure } from './finance-errors';
import { runFinanceTool } from './finance-mcp';
import { reviewInTerminal } from './terminal';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { callVault } from './vault-socket';
import type { FileVaultStorage } from './vault-storage';

const accountId = '10000000-0000-4000-8000-000000000001';
const movementId = '10000000-0000-4000-8000-000000000002';
const signal = new AbortController().signal;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function testVault() {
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
    data: { debtPayments: [{ plannedMinor: '200', paidMinor: '0', remainingMinor: '200' }] },
  });

  await expect(vault.change(head, plan, digest)).resolves.toMatchObject({ status: 'applied' });

  expect(write).toHaveBeenCalledOnce();
  expect(financeFailure(new Error('debt_plan_stale'))).toMatchObject({ error: 'debt_plan_stale' });

  const cancellation = await call('nive_propose_debt_plan_cancellation', { currency: 'MXN', startMonth });

  expect(parseFinanceArgs(['debt', 'cancel', '--currency', 'MXN', '--start-month', startMonth])).toMatchObject({
    read: { query: 'debt-plan-cancellation', currency: 'MXN', startMonth },
  });

  if (!('data' in cancellation) || !('cancellation' in cancellation.data)) {
    throw new Error('Expected a cancellation proposal');
  }

  const cancellationPlan = cancellation.data.plan;
  const cancellationDigest = await changePlanDigest(cancellationPlan);

  expect(write).toHaveBeenCalledOnce();
  expect(formatFinanceResult(cancellation, false)).toContain(`Cancel MXN debt payoff from ${startMonth} onward.`);

  await expect(vault.change(head, cancellationPlan)).resolves.toMatchObject({ status: 'approval_required' });

  expect(write).toHaveBeenCalledOnce();

  await expect(vault.change(head, cancellationPlan, cancellationDigest)).resolves.toMatchObject({
    status: 'applied',
  });

  await expect(call('nive_list_budgets', { month: startMonth })).resolves.toMatchObject({ data: { debtPayments: [] } });
});
it('checks the full prospective debt plan and receipt against the ledger byte limit at proposal and apply', async () => {
  const { head, vault } = testVault();
  const today = localCalendarDate();
  const startMonth = nextBudgetPeriod(budgetPeriodContaining('monthly', today)).start.slice(0, 7);
  const installment = { totalMinor: '200', months: 2, installmentMinor: '100', firstDueMonth: startMonth };
  let ledger = addAccount(emptyLedger(), accountId, {
    name: 'Tarjeta sintética',
    currency: 'MXN',
    openingMinor: '-1000',
    profile: {
      kind: 'debt',
      subtype: 'credit_card',
      annualRateBps: 0,
      minimumPaymentMinor: '0',
      paymentDay: 31,
      statementCutDay: 20,
      installments: Array.from({ length: 5000 }, () => installment),
    },
  });

  vi.spyOn(vault, 'readObject').mockImplementation(async () => ({ value: ledger, revision: 4 }));
  const write = vi.spyOn(vault, 'writeObject');
  const query = {
    query: 'debt-plan',
    currency: 'MXN',
    monthlyCapMinor: '1000',
    strategy: 'avalanche',
    startMonth,
  } as const;
  const reply = await vault.query(query);

  if (!('data' in reply) || !('forecast' in reply.data) || !reply.data.plan) {
    throw new Error('Expected a feasible proposal under the limit');
  }

  const { plan } = reply.data;
  const digest = await changePlanDigest(plan);
  const applied = await applyChangePlan(ledger, plan, digest, () => crypto.randomUUID(), today);
  const padding = { requestId: crypto.randomUUID(), digest: 'a'.repeat(64), results: [] as { accountId: string }[] };
  const prospective = { ...applied.ledger, history: [padding, ...applied.ledger.history!] };
  const entry = { accountId };
  const count = Math.floor((maxVaultPlaintextBytes - bytes(prospective)) / (bytes(entry) + 1)) + 1;

  padding.results = Array.from({ length: count }, () => entry);
  ledger = { ...ledger, history: [padding] };

  expect(bytes(ledger)).toBeLessThan(maxVaultPlaintextBytes);
  expect(bytes({ ...prospective, history: [padding] })).toBeLessThan(maxVaultPlaintextBytes);
  expect(bytes(prospective)).toBeGreaterThan(maxVaultPlaintextBytes);

  await expect(vault.query(query)).rejects.toThrow('ledger_quota_exceeded');

  await expect(vault.change(head, plan)).rejects.toThrow('ledger_quota_exceeded');

  await expect(vault.change(head, plan, digest)).rejects.toThrow('ledger_quota_exceeded');

  expect(financeFailure(new Error('ledger_quota_exceeded'))).toMatchObject({ error: 'ledger_quota_exceeded' });
  expect(write).not.toHaveBeenCalled();
});

it('distinguishes same-named debt accounts and their different payments in terminal and MCP review', async () => {
  const { vault } = testVault();
  const startMonth = nextBudgetPeriod(budgetPeriodContaining('monthly', localCalendarDate())).start.slice(0, 7);
  const profile = {
    kind: 'debt',
    subtype: 'credit_card',
    annualRateBps: 1200,
    minimumPaymentMinor: '100',
    paymentDay: 31,
    statementCutDay: 20,
  } as const;
  const account = { name: 'Synthetic Visa', currency: 'MXN', openingMinor: '-1000', profile } as const;
  const ledger = addAccount(addAccount(emptyLedger(), accountId, account), movementId, {
    ...account,
    profile: { ...profile, annualRateBps: 0 },
  });

  vi.spyOn(vault, 'readObject').mockResolvedValue({ value: ledger, revision: 4 });
  const reply = await vault.query({
    query: 'debt-plan',
    currency: 'MXN',
    monthlyCapMinor: '600',
    strategy: 'avalanche',
    startMonth,
  });

  if (!('data' in reply) || !('forecast' in reply.data) || !reply.data.plan) {
    throw new Error('Expected a debt proposal');
  }

  const client = {
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: vi.fn().mockResolvedValue({ action: 'decline' }),
  };
  const apply = vi.fn<typeof callVault>();

  await expect(
    reviewMcpChanges({ plan: reply.data.plan }, client, '/synthetic', { requestId: 1, signal }, apply),
  ).resolves.toEqual({ status: 'decline' });

  expect(apply).not.toHaveBeenCalled();
  const dialog = client.elicitInput.mock.lastCall?.[0].message as string;
  const write = vi.fn();

  await reviewInTerminal({ kind: 'changes', plan: reply.data.plan }, { isTTY: true, write, question: async () => 'n' });

  for (const review of [formatFinanceResult(reply, false), write.mock.calls.flat().join(''), dialog]) {
    expect(review).toContain('"Synthetic Visa (000001)" · Recorded amount owed MXN 10.00 · First payment MXN 5.00');
    expect(review).toContain('"Synthetic Visa (000002)" · Recorded amount owed MXN 10.00 · First payment MXN 1.00');
  }
});
