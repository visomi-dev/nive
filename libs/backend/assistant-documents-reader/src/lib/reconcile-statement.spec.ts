import { expect, it } from 'vitest';

import { reconcileStatement } from './reconcile-statement';

it('compares each available total in exact minor units', () => {
  expect(
    reconcileStatement({
      currency: 'MXN',
      movements: ['90071992547409.93', '0.01', '-0.03'],
      credits: '90071992547409.94',
      debits: '0.03',
      opening: '0.10',
      closing: '90071992547410.01',
    }),
  ).toEqual({ status: 'matches', credits: 'matches', debits: 'matches', balance: 'matches' });
});

it('reports a mismatch when another check matches', () => {
  expect(
    reconcileStatement({ currency: 'KWD', movements: ['0.002', '-0.001'], credits: '0.002', debits: '0.002' }),
  ).toEqual({ status: 'mismatches', credits: 'matches', debits: 'mismatches', balance: 'not_available' });
});

it('marks missing or malformed evidence unavailable and keeps independent checks', () => {
  expect(reconcileStatement({ currency: 'JPY', movements: ['-35'], credits: '', opening: '-90' })).toEqual({
    status: 'not_available',
    credits: 'not_available',
    debits: 'not_available',
    balance: 'not_available',
  });
  expect(reconcileStatement({ currency: 'JPY', movements: ['-35'], debits: '35', closing: '-90' })).toEqual({
    status: 'matches',
    credits: 'not_available',
    debits: 'matches',
    balance: 'not_available',
  });
  expect(reconcileStatement({ currency: 'JPY', movements: ['35.01'], credits: '35' }).status).toBe('not_available');
});

it('checks a statement without movements against equal opening and closing balances', () => {
  expect(reconcileStatement({ currency: 'MXN', movements: [], opening: '-1.00', closing: '-1.00' }).balance).toBe(
    'matches',
  );
});
