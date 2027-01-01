import { addAccount, emptyLedger, type Currency } from '@nive/finance';
import { describe, expect, it } from 'vitest';

import { formatLedgerMoney, ledgerCurrencyDisplay } from './ledger-view';

const cases = [
  { currency: 'MXN', whole: '-153600', fraction: '153650', narrow: '$', es: '$', en: 'MX$' },
  { currency: 'USD', whole: '-153600', fraction: '153650', narrow: '$', es: 'USD ', en: '$' },
  { currency: 'EUR', whole: '-153600', fraction: '153650', narrow: '€', es: 'EUR ', en: '€' },
  { currency: 'JPY', whole: '-1536', fraction: '1536', narrow: '¥', es: 'JPY ', en: '¥' },
  { currency: 'KWD', whole: '-1536000', fraction: '1536505', narrow: 'KWD ', es: 'KWD ', en: 'KWD ' },
] as const;

function ledgerWithCurrencies(currencies: readonly Currency[]) {
  return currencies.reduce(
    (ledger, currency) => addAccount(ledger, crypto.randomUUID(), { name: currency, currency, openingMinor: '0' }),
    emptyLedger(),
  );
}

it('counts each account currency and includes the currencies of imported amounts', () => {
  const ledger = ledgerWithCurrencies(['MXN', 'USD']);

  expect(ledgerCurrencyDisplay(undefined)).toBe('own');
  expect(ledgerCurrencyDisplay(ledgerWithCurrencies(['USD']), ['USD', undefined])).toBe('own');
  expect(ledgerCurrencyDisplay(ledgerWithCurrencies(['USD']), ['MXN'])).toBe('symbol');
  expect(ledgerCurrencyDisplay({ accounts: ledger.accounts.map((account) => ({ ...account, archived: true })) })).toBe(
    'symbol',
  );
});

describe.each(['es', 'en'] as const)('ledger currency display in %s', (locale) => {
  it.each(cases)('uses narrow and standard symbols for $currency in their respective contexts', (row) => {
    const { currency, whole, fraction, narrow } = row;
    const single = ledgerCurrencyDisplay(ledgerWithCurrencies([currency]));
    const mixed = ledgerCurrencyDisplay(ledgerWithCurrencies(cases.map((entry) => entry.currency)));
    const format = (minor: string, display: typeof single | 'code') =>
      formatLedgerMoney(minor, currency, locale, display, true).replaceAll('\u00a0', ' ');

    expect(format(whole, single)).toBe(`-${narrow}1,536`);
    expect(format(whole, mixed)).toBe(`-${row[locale]}1,536`);
    expect(format('0', single)).toBe(`${narrow}0`);
    expect(format('0', mixed)).toBe(`${row[locale]}0`);
    expect(format(whole, 'code')).toBe(`-${currency} 1,536`);

    const decimal = { JPY: '', KWD: '.505', MXN: '.50', USD: '.50', EUR: '.50' };

    expect(format(fraction, mixed)).toBe(`${row[locale]}1,536${decimal[currency]}`);
  });
});
