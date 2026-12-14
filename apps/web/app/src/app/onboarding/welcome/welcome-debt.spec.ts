import { addAccount, emptyLedger, type Ledger } from '@nive/finance';

import type { LedgerStore } from '../../finance/personal/ledger-store';

import { defaultCheckpoint } from './welcome-checkpoint';
import { debtOwedMinor, savedWelcomeDebt, saveWelcomeDebt, welcomeDebtAccount, type DebtProfile } from './welcome-debt';

const authorize = () => true;

const card: DebtProfile = {
  kind: 'debt',
  subtype: 'credit_card',
  annualRateBps: 1200,
  minimumPaymentMinor: '30000',
  paymentDay: 21,
  statementCutDay: 10,
};
const loan: DebtProfile = {
  kind: 'debt',
  subtype: 'fixed_loan',
  annualRateBps: 800,
  fixedPaymentMinor: '24000',
  paymentDay: 15,
};

it.each([
  ['', null],
  ['0', null],
  ['-1', null],
  ['10.001', null],
  ['1,200', null],
  [' 100.25 ', '10025'],
])('parses the outstanding amount %s as %s', (input, expected) => expect(debtOwedMinor(input)).toBe(expected));

it.each([card, loan])('maps $subtype to its own debt profile and a negative opening balance', (profile) => {
  expect(welcomeDebtAccount(profile, profile.subtype, '125000')).toMatchObject({
    openingMinor: '-125000',
    currency: 'MXN',
    profile,
  });

  expect(welcomeDebtAccount(profile, profile.subtype, '0')).toBeNull();
  expect(welcomeDebtAccount(undefined, profile.subtype, '125000')).toBeNull();
});

it('keeps an approved onboarding account singular across retries and finds it from the receipt', async () => {
  let ledger = emptyLedger();
  const update = vi.fn(async (apply: (before: Ledger) => Ledger) => {
    ledger = apply(ledger);
  });
  const store = {
    guardReady: () => authorize,
    runtimeSnapshot: async () => ({ ledger, revision: 2 }),
    update,
  } as unknown as LedgerStore;
  const draft = { ...defaultCheckpoint(crypto.randomUUID()), goal: 'debt' as const };
  const account = welcomeDebtAccount(card, draft.debtType, '75050')!;

  await saveWelcomeDebt(store, draft, account, '2026-12-14', authorize);

  await saveWelcomeDebt(store, draft, account, '2026-12-14', authorize);

  expect(update).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.any(Function), 2);
  expect(ledger.accounts).toEqual([expect.objectContaining(account)]);
  expect(ledger.debtPlans).toBeUndefined();
  expect(savedWelcomeDebt(ledger, draft)).toEqual(ledger.accounts[0]);
  expect(savedWelcomeDebt(addAccount(emptyLedger(), crypto.randomUUID(), account), draft)).toBeUndefined();
  expect(savedWelcomeDebt(ledger, { ...draft, debtType: 'fixed_loan' })).toBeUndefined();
});
