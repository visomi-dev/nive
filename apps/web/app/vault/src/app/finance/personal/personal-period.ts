import { personalMonths, type Ledger } from '@nive/finance';

import { formatLedgerDate, formatLedgerMoney, ledgerCurrencyDisplay } from './ledger-view';

export function personalMonthChoices(ledger: Ledger, locale: string) {
  const months = personalMonths(ledger);
  const display = ledgerCurrencyDisplay(ledger);

  return months.map(({ month, totals }) => ({
    value: month,
    label: formatLedgerDate(month, locale, true),
    total: totals.map(({ currency, minor }) => formatLedgerMoney(minor, currency, locale, display, true)).join(' · '),
  }));
}
