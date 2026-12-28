import { addAccount, archiveAccount, emptyLedger, parseMoney, postMovement, voidMovement } from '@nive/finance';

import { personalAccountBalances, personalSummary } from './personal-summary';

const id = (index: number) => `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const today = '2026-12-15';

it('only totals known active balances by currency, preserving JPY and KWD precision', () => {
  const cash = { name: 'Synthetic account', currency: 'MXN', openingMinor: '0' } as const;
  let ledger = addAccount(emptyLedger(), id(1), cash);

  ledger = addAccount(ledger, id(2), { ...cash, currency: 'JPY', openingMinor: parseMoney('9007199254740993', 'JPY') });
  ledger = addAccount(ledger, id(3), { ...cash, currency: 'KWD', openingMinor: parseMoney('0.001', 'KWD') });
  ledger = addAccount(ledger, id(4), { ...cash, openingMinor: '700' });
  ledger = archiveAccount(ledger, id(4), today);
  ledger = addAccount(ledger, id(5), { ...cash, profile: { kind: 'savings' } });
  ledger = addAccount(ledger, id(6), { ...cash, profile: { kind: 'investment' } });

  expect(personalSummary(ledger, today)).toMatchObject({
    accounts: [
      { currency: 'JPY', minor: '9007199254740993' },
      { currency: 'KWD', minor: '1' },
      { currency: 'MXN', minor: '0' },
    ],
    missingBalances: true,
  });

  expect(personalAccountBalances(ledger, today).map(({ withoutBalance }) => withoutBalance)).toEqual([
    true,
    false,
    false,
    false,
    false,
    false,
  ]);
});

it('ignores future and voided income, but counts an incoming transfer even when the balance stays negative', () => {
  const cash = { name: 'Synthetic account', currency: 'MXN', openingMinor: '0' } as const;
  let ledger = addAccount(emptyLedger(), id(1), cash);
  const expense = { kind: 'expense', date: today, accountId: id(1), amountMinor: '85', note: '' } as const;

  ledger = postMovement(ledger, id(10), expense);
  ledger = postMovement(ledger, id(11), { ...expense, kind: 'income', date: '2026-12-16' });
  ledger = voidMovement(postMovement(ledger, id(12), { ...expense, kind: 'income' }), id(12));

  expect(personalSummary(ledger, today)).toMatchObject({ accounts: [], missingBalances: true });
  expect(personalAccountBalances(ledger, today)[0]).toMatchObject({ balanceMinor: '-85', withoutBalance: true });

  ledger = addAccount(ledger, id(2), { ...cash, openingMinor: '100' });
  ledger = postMovement(ledger, id(13), {
    ...expense,
    kind: 'transfer',
    accountId: id(2),
    destinationId: id(1),
    amountMinor: '1',
  });

  expect(personalAccountBalances(ledger, today)[0]).toMatchObject({ balanceMinor: '-84', withoutBalance: false });
  expect(personalSummary(ledger, today)).toMatchObject({
    accounts: [{ currency: 'MXN', minor: '15' }],
    missingBalances: false,
  });
});
