import { LOCALE_ID, Pipe, inject } from '@angular/core';
import type { PipeTransform } from '@angular/core';
import { formatMoney, type Currency, type ImportSource, type Ledger, type MovementInput } from '@nive/finance';

import type { ActivityDevice } from '../../db/personal-activity';

import { LedgerDay } from './ledger-day';

export { localCalendarDate as localDate } from '@nive/finance';

export function activityDeviceLabel(device: ActivityDevice): string {
  return device === 'unnamed'
    ? $localize`:@@personalActivityAssistantMark:Saved with your AI assistant`
    : $localize`:@@personalActivityUnlinkedMark:Saved with an unlinked assistant`;
}

export function debtPlanFragment(accountId: string): string {
  return `debt-plan-${accountId}`;
}

export function movementName(kind: MovementInput['kind']): string {
  switch (kind) {
    case 'income':
      return $localize`:@@personalKindIncome:Income`;
    case 'expense':
      return $localize`:@@personalKindExpense:Expense`;
    case 'transfer':
      return $localize`:@@personalKindTransfer:Transfer`;
  }
}

export function sourceText(source: ImportSource): string {
  return [source.format.toUpperCase(), source.document, source.sheet, source.row, source.page, source.reference]
    .filter(Boolean)
    .join(' · ');
}

function financeLocale(locale: string): string {
  return locale === 'es' ? 'es-MX' : locale;
}

/** Create a formatter in the consuming view's injection context. */
export function ledgerDayFormatter(locale: string, month: 'short' | 'long') {
  const today = inject(LedgerDay).today;
  const options = { day: 'numeric', month, timeZone: 'UTC' } as const;
  const dateLocale = financeLocale(locale);
  const withoutYear = new Intl.DateTimeFormat(dateLocale, options);
  const withYear = new Intl.DateTimeFormat(dateLocale, { ...options, year: 'numeric' });

  return {
    format(date: Date): string {
      return (date.getUTCFullYear() === Number(today().slice(0, 4)) ? withoutYear : withYear).format(date);
    },
  };
}

export function formatLedgerDate(value: string, locale: string, month = false): string {
  const options: Intl.DateTimeFormatOptions = month
    ? { year: 'numeric', month: 'long', timeZone: 'UTC' }
    : { dateStyle: 'medium', timeZone: 'UTC' };
  const date = month ? `${value}-01` : value;

  return new Intl.DateTimeFormat(financeLocale(locale), options).format(new Date(`${date}T00:00:00Z`));
}

export function formatLedgerRange(start: string, end: string, locale: string, includeYear: boolean): string {
  const range = new Intl.DateTimeFormat(financeLocale(locale), {
    day: 'numeric',
    month: 'short',
    ...(includeYear && { year: 'numeric' }),
    timeZone: 'UTC',
  }).formatRange(new Date(`${start}T00:00:00Z`), new Date(`${end}T00:00:00Z`));

  return locale.startsWith('es') ? range.replaceAll(' de ', ' ').replace('–', ' – ') : range;
}

export type LedgerCurrencyDisplay = 'own' | 'symbol';

export function ledgerCurrencyDisplay(
  ledger: Pick<Ledger, 'accounts'> | null | undefined,
  extraCurrencies: readonly (Currency | undefined)[] = [],
): LedgerCurrencyDisplay {
  const currencies = new Set(ledger?.accounts.map(({ currency }) => currency));

  for (const currency of extraCurrencies) {
    if (currency !== undefined) {
      currencies.add(currency);
    }
  }

  return currencies.size > 1 ? 'symbol' : 'own';
}

export function formatLedgerMoney(
  minor: string,
  currency: Currency,
  locale: string,
  currencyDisplay: Intl.NumberFormatOptions['currencyDisplay'] | 'own' = 'code',
  stripWholeFraction = false,
): string {
  const decimal = formatMoney(minor, currency);
  const display = new Intl.NumberFormat(financeLocale(locale), {
    style: 'currency',
    currency,
    currencyDisplay: currencyDisplay === 'own' ? 'narrowSymbol' : currencyDisplay,
    ...(stripWholeFraction && /\.0+$/.test(decimal) && { minimumFractionDigits: 0, maximumFractionDigits: 0 }),
  });

  // Intl accepts decimal strings and preserves their precision beyond Number.MAX_SAFE_INTEGER.
  return display.format(decimal as unknown as number);
}

@Pipe({ name: 'ledgerMoney' })
export class LedgerMoney implements PipeTransform {
  private readonly locale = inject(LOCALE_ID);

  transform(
    minor: string,
    currency: Currency,
    currencyDisplay?: Intl.NumberFormatOptions['currencyDisplay'] | 'own',
    stripWholeFraction = false,
  ): string {
    return formatLedgerMoney(minor, currency, this.locale, currencyDisplay, stripWholeFraction);
  }
}

@Pipe({ name: 'ledgerDate' })
export class LedgerDate implements PipeTransform {
  private readonly locale = inject(LOCALE_ID);

  transform(value: string | null, month = false): string {
    return value ? formatLedgerDate(value, this.locale, month) : '';
  }
}
