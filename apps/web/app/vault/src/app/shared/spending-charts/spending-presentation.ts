import type { compareSpending, Currency } from '@nive/finance';

import { formatLedgerMoney, type LedgerCurrencyDisplay } from '../../finance/personal/ledger-view';

export const magnitude = (value: bigint) => (value < 0n ? -value : value);

export function extent(value: bigint, max: bigint): number {
  return max === 0n ? 0 : Number((magnitude(value) * 10_000n) / max) / 100;
}

export function spendingComparisonText(
  { throughDay, previousTotal, difference }: ReturnType<typeof compareSpending>,
  month: string,
  currency: Currency,
  locale: string,
  display: LedgerCurrencyDisplay = 'own',
): string {
  const period = comparisonPeriod(month, throughDay);

  if (previousTotal === 0n) {
    return $localize`:@@chartsNoPreviousSpending:No spending ${period}:INTERPOLATION:`;
  }

  if (difference === 0n) {
    return $localize`:@@chartsEqual:Same as you spent ${period}:INTERPOLATION:`;
  }

  const amount = formatLedgerMoney(magnitude(difference).toString(), currency, locale, display, true);

  return difference > 0n
    ? $localize`:@@chartsMore:${amount}:INTERPOLATION: more than you spent ${period}:INTERPOLATION_1:`
    : $localize`:@@chartsLess:${amount}:INTERPOLATION: less than you spent ${period}:INTERPOLATION_1:`;
}

function comparisonPeriod(month: string, throughDay: number | undefined): string {
  if (throughDay === undefined) {
    return $localize`:@@chartsFullPreviousMonth:in ${month}:month:`;
  }

  return throughDay === 1
    ? $localize`:@@chartsFirstDay:on ${month}:month: 1`
    : $localize`:@@chartsThroughDay:from ${month}:month: 1 to ${throughDay}:day:`;
}
