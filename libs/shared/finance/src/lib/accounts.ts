import { z } from 'zod';

// Nive v6 represents money as canonical signed minor-unit strings.
export const currency = z.enum(['MXN', 'USD', 'EUR', 'JPY', 'KWD']);
export type Currency = z.infer<typeof currency>;
export const defaultCurrency = 'MXN' satisfies Currency;
const precision: Record<Currency, number> = { MXN: 2, USD: 2, EUR: 2, JPY: 0, KWD: 3 };

export const signedMinor = z.string().regex(/^(0|-?[1-9][0-9]{0,17})$/);

export const positiveMinor = z.string().regex(/^[1-9][0-9]{0,17}$/);
export const signedTotalMinor = z.string().regex(/^(0|-?[1-9][0-9]{0,22})$/);
export const ledgerLabel = z.string().trim().min(1).max(80);

const installmentMonth = z.string().regex(/^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/);
const installmentFields = z.strictObject({
  totalMinor: positiveMinor,
  months: z.number().int().min(2),
  installmentMinor: positiveMinor,
  firstDueMonth: installmentMonth,
});
const cardInstallment = installmentFields.refine(
  ({ totalMinor, months, installmentMinor }) => {
    const regular = BigInt(installmentMinor);
    const earlierPayments = BigInt(months - 1);
    const last = BigInt(totalMinor) - regular * earlierPayments;

    // Rounding down can leave up to one extra minor unit per earlier installment.
    return last > 0n && last <= regular + earlierPayments;
  },
  {
    path: ['installmentMinor'],
    message: 'The installments must add up to the purchase total.',
    when: ({ value }) => installmentFields.safeParse(value).success,
  },
);

const monthlyDay = z.number().int().min(1).max(31);
const debtTerms = {
  kind: z.literal('debt'),
  annualRateBps: z.number().int().nonnegative(),
  paymentDay: monthlyDay,
};

export const debtProfile = z.discriminatedUnion('subtype', [
  z.strictObject({
    ...debtTerms,
    subtype: z.literal('credit_card'),
    minimumPaymentMinor: z.union([z.literal('0'), positiveMinor]),
    statementCutDay: monthlyDay,
    installments: z.array(cardInstallment).optional(),
  }),
  z.strictObject({
    ...debtTerms,
    subtype: z.literal('fixed_loan'),
    fixedPaymentMinor: positiveMinor,
    termMonths: z.number().int().positive().optional(),
  }),
]);

export const accountProfile = z.discriminatedUnion('kind', [
  debtProfile,
  z.strictObject({ kind: z.enum(['savings', 'investment']) }),
]);
export type AccountProfile = z.infer<typeof accountProfile>;

export const legacyAccount = z.strictObject({
  id: z.uuid(),
  name: ledgerLabel,
  currency,
  openingMinor: signedMinor,
  archived: z.boolean().optional(),
});

export const accountRecord = legacyAccount.extend({
  profile: accountProfile.optional(),
  archivedOn: z.iso.date().optional(),
});
export const accountInput = accountRecord.omit({ id: true, archived: true, archivedOn: true });

export function isSavingsDestination(profile: AccountProfile | null | undefined): boolean {
  return profile?.kind === 'savings' || profile?.kind === 'investment';
}

type NamedRecord = { id: string; name: string };

export function distinctLedgerLabel(records: readonly NamedRecord[], record: NamedRecord): string {
  const name = record.name.toLowerCase();
  const peers = records.filter((other) => other.id !== record.id && other.name.toLowerCase() === name);

  if (!peers.length) {
    return record.name;
  }

  const id = record.id.replaceAll('-', '');
  const peerIds = peers.map((other) => other.id.replaceAll('-', ''));
  let length = 6;

  while (length < id.length && peerIds.some((other) => other.endsWith(id.slice(-length)))) {
    length++;
  }

  return `${record.name} (${id.slice(-length)})`;
}

export function parseMoney(decimal: string, code: Currency): string {
  const digits = precision[code];

  if (!/^-?(0|[1-9][0-9]{0,17})(\.[0-9]{1,3})?$/.test(decimal)) {
    throw new Error('amount_invalid');
  }

  const negative = decimal.startsWith('-');
  const [whole, fraction = ''] = (negative ? decimal.slice(1) : decimal).split('.');

  if (fraction.length > digits) {
    throw new Error('amount_invalid');
  }

  const value = BigInt(whole) * BigInt(`1${'0'.repeat(digits)}`) + BigInt(fraction.padEnd(digits, '0') || '0');

  return signedMinor.parse((negative ? -value : value).toString());
}

export function formatMoney(amount: string, code: Currency): string {
  const digits = precision[code];
  const factor = BigInt(`1${'0'.repeat(digits)}`);
  const value = BigInt(amount);
  const absolute = value < BigInt(0) ? -value : value;
  const fraction = digits ? `.${(absolute % factor).toString().padStart(digits, '0')}` : '';

  return (value < BigInt(0) ? '-' : '') + (absolute / factor).toString() + fraction;
}
