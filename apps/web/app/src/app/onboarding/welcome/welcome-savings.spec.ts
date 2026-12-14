import { addAccount, changePlanDigest, emptyLedger, type Ledger } from '@nive/finance';

import type { LedgerStore } from '../../finance/personal/ledger-store';

import { defaultCheckpoint, type WelcomeCheckpoint } from './welcome-checkpoint';
import {
  isGuidedSavings,
  saveWelcomeSavings,
  savingsTargetDate,
  savingsTargetMinor,
  type SavingsReview,
} from './welcome-savings';

const authorize = () => true;
const review: SavingsReview = {
  startDate: '2026-08-31',
  targetDate: '2027-02-28',
  targetMinor: '600000',
  accountId: undefined,
};

function fixture(initial = emptyLedger()) {
  let ledger = initial;
  const update = vi.fn(async (apply: (input: Ledger) => Ledger) => {
    ledger = apply(ledger);
  });
  const store = {
    guardReady: () => authorize,
    runtimeSnapshot: async () => ({ ledger, revision: 7 }),
    update,
  } as unknown as LedgerStore;

  return { store, update, result: () => ledger };
}

it('includes savings in the file import flow and leaves the agent to its own setup', () => {
  const draft = { ...defaultCheckpoint(crypto.randomUUID()), goal: 'saving' as const };

  expect(isGuidedSavings({ ...draft, method: 'web' })).toBe(true);
  expect(isGuidedSavings({ ...draft, method: 'import' })).toBe(true);
  expect(isGuidedSavings({ ...draft, method: 'agent' })).toBe(false);
});

it.each<[string, WelcomeCheckpoint['horizon'], string]>([
  ['2026-01-31', '3', '2026-04-30'],
  ['2026-08-31', '6', '2027-02-28'],
  ['2027-08-31', '6', '2028-02-29'],
  ['2024-02-29', '12', '2025-02-28'],
  ['2026-12-14', '6', '2027-06-14'],
])('adds calendar months with a valid end date for %s + %s', (start, horizon, expected) => {
  expect(savingsTargetDate(start, horizon)).toBe(expected);
});

it.each(['', '0', '-1', '12.345', '1e3', '6,000.00', '900000000000000000.00'])(
  'rejects an invalid MXN target %s',
  (raw) => {
    expect(savingsTargetMinor(raw)).toBeNull();
  },
);

it('parses a positive MXN target in exact minor units', () => {
  expect(savingsTargetMinor(' 6000.01 ')).toBe('600001');
});

it('commits an explicit starter account and goal together and replays the same request once', async () => {
  const { store, update, result } = fixture();
  const saveId = crypto.randomUUID();

  await saveWelcomeSavings(store, saveId, review, authorize);

  const ledger = result();
  const [{ id: accountId, ...account }] = ledger.accounts;
  const [{ id: goalId, ...goal }] = ledger.goals!;

  expect(account).toEqual({ name: 'Savings', openingMinor: '0', currency: 'MXN', profile: { kind: 'savings' } });
  expect(goal).toEqual({
    accountId,
    name: 'My savings goal',
    currency: 'MXN',
    targetMinor: '600000',
    startDate: '2026-08-31',
    targetDate: '2027-02-28',
  });

  expect(goalId).not.toBe(accountId);

  const digest = await changePlanDigest({
    requestId: saveId,
    operations: [
      { kind: 'add_account', accountId, account },
      { kind: 'add_goal', goalId, goal },
    ],
  });

  expect(ledger.history).toEqual([{ requestId: saveId, digest, results: [{ accountId }, { goalId }] }]);
  expect(update).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), 7);

  await saveWelcomeSavings(store, saveId, { ...review, targetMinor: '970000' }, authorize);

  expect(update).toHaveBeenCalledTimes(1);
  expect(result()).toBe(ledger);
});

it.each(['savings', 'investment'] as const)('reuses the reviewed active MXN %s account', async (kind) => {
  const accountId = crypto.randomUUID();
  const ledger = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic destination',
    currency: 'MXN',
    openingMinor: '500',
    profile: { kind },
  });
  const { store, result } = fixture(ledger);

  await saveWelcomeSavings(store, crypto.randomUUID(), { ...review, accountId }, authorize);

  expect(result().accounts).toEqual(ledger.accounts);
  expect(result().goals).toEqual([expect.objectContaining({ accountId })]);
});

it('refuses to save if a different account becomes the destination after review', async () => {
  const ledger = addAccount(emptyLedger(), crypto.randomUUID(), {
    name: 'Synthetic concurrent destination',
    currency: 'MXN',
    openingMinor: '0',
    profile: { kind: 'savings' },
  });
  const { store, update } = fixture(ledger);

  await expect(saveWelcomeSavings(store, crypto.randomUUID(), review, authorize)).rejects.toMatchObject({
    code: 'revision-conflict',
  });

  expect(update).not.toHaveBeenCalled();
});
