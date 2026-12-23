import { parseMoney, positiveMinor, type Currency } from '@nive/finance';

/** A lone comma followed by exactly three digits could mean grouping or a decimal. */
export function parsePositiveAmount(value: string, currency: Currency): string {
  const amount = value.trim();

  if (/^\d+(?:\.\d+)?$/.test(amount)) {
    return positiveMinor.parse(parseMoney(amount, currency));
  }

  if (/^\d+,\d{1,2}$/.test(amount)) {
    return positiveMinor.parse(parseMoney(amount.replace(',', '.'), currency));
  }

  if (/^\d{1,3}(?:,\d{3})+\.\d+$/.test(amount) || /^\d{1,3}(?:,\d{3}){2,}$/.test(amount)) {
    return positiveMinor.parse(parseMoney(amount.replaceAll(',', ''), currency));
  }

  throw new Error('invalid_amount');
}
