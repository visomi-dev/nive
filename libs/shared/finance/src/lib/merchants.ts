import { z } from 'zod';

import { currency, signedTotalMinor, type Currency } from './accounts';
import { type merchantIssuer, ownerRfc } from './cfdi-evidence';
import { normalizedItemName, quantityThousandths } from './expense-items';

// Enable only after the compatible readers are released and installed.
export const merchantWritesEnabled = false;
export const maxMerchants = 500;
export const maxMerchantLinks = 100;
/** Only the latest requests are kept, so retry protection never blocks later changes. */
export const maxMerchantRequests = 100;
export const merchantRequestsField = z
  .array(
    z.strictObject({
      requestId: z.uuid(),
      digest: z.hash('sha256'),
    }),
  )
  .min(1)
  .max(maxMerchantRequests)
  .optional();

export function requireMerchantWrites() {
  if (!merchantWritesEnabled) {
    throw new Error('merchant_write_unavailable');
  }
}

const countryCodes = new Set(
  (
    'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
    'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
    'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
    'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ ' +
    'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ ' +
    'TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
  ).split(' '),
);

export const merchantName = z.string().trim().min(1).max(140);
const identification = z.strictObject({
  country: z
    .string()
    .trim()
    .length(2)
    .toUpperCase()
    .refine((country) => countryCodes.has(country)),
  type: z
    .string()
    .min(1)
    .max(24)
    .refine((type) => type.trim().length > 0),
  number: z
    .string()
    .min(1)
    .max(64)
    .refine((number) => number.trim().length > 0),
});
const isRfc = ({ country, type }: { country: string; type: string }) =>
  country === 'MX' && normalizeIdentification(type) === 'rfc';

export const merchantIdentification = identification
  .refine((value) => value.country !== 'MX' || (isRfc(value) && ownerRfc.safeParse(value.number).success), {
    path: ['number'],
  })
  .overwrite((value) => (isRfc(value) ? { ...value, type: 'RFC', number: value.number.trim().toUpperCase() } : value));
export const merchantInput = z.strictObject({
  name: merchantName,
  aliases: z.array(merchantName).max(8).optional(),
  identifications: z.array(merchantIdentification).max(8).optional(),
});
export const merchant = merchantInput.extend({ id: z.uuid(), archived: z.literal(true).optional() });
export const merchantsField = z
  .array(merchant)
  .min(1)
  .max(maxMerchants)
  .refine((rows) => new Set(rows.map(({ id }) => id)).size === rows.length)
  .optional();
export { merchantIssuer } from './cfdi-evidence';
export type Merchant = z.infer<typeof merchant>;
export type MerchantIssuer = z.infer<typeof merchantIssuer>;
export type MerchantIdentification = z.infer<typeof merchantIdentification>;

function normalizeIdentification(value: string) {
  return value.normalize('NFKC').trim().toLowerCase();
}
const genericRfc = new Set(['XAXX010101000', 'XEXX010101000']);
const identificationKey = (value: MerchantIdentification) =>
  JSON.stringify([value.country, normalizeIdentification(value.type), normalizeIdentification(value.number)]);

export const merchantChange = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('add'), value: merchantInput }),
  z.strictObject({ kind: z.literal('edit'), merchantId: z.uuid(), changes: merchantInput.partial() }),
  z.strictObject({ kind: z.literal('archive'), merchantId: z.uuid() }),
  z.strictObject({ kind: z.literal('restore'), merchantId: z.uuid() }),
  z.strictObject({ kind: z.literal('merge'), merchantId: z.uuid(), intoMerchantId: z.uuid() }),
  z.strictObject({
    kind: z.literal('link'),
    links: z
      .array(z.strictObject({ expenseId: z.uuid(), merchantId: z.uuid().nullable() }))
      .min(1)
      .max(maxMerchantLinks)
      .refine((links) => new Set(links.map(({ expenseId }) => expenseId)).size === links.length),
  }),
]);
export type MerchantChange = z.infer<typeof merchantChange>;
export const merchantChangeNeedsApproval = (change: MerchantChange) =>
  change.kind === 'archive' || change.kind === 'merge' || (change.kind === 'link' && change.links.length > 1);

export function requireMerchant(merchants: readonly Merchant[] | undefined, id: string, active = false) {
  const value = merchants?.find((row) => row.id === id);

  if (!value) {
    throw new Error('merchant_not_found');
  }

  if (active && value.archived) {
    throw new Error('merchant_archived');
  }

  return value;
}

function distinct<T>(items: readonly T[], key: (item: T) => string) {
  const seen = new Set<string>();

  return items.filter((item) => {
    const value = key(item);

    if (seen.has(value)) {
      return false;
    }

    seen.add(value);

    return true;
  });
}

export function changeMerchants(
  merchants: readonly Merchant[] | undefined,
  change: Exclude<MerchantChange, { kind: 'link' }>,
  id: string,
): Merchant[] {
  if (change.kind === 'add') {
    if (merchants?.some((row) => row.id === id)) {
      throw new Error('merchant_conflict');
    }

    if ((merchants?.length ?? 0) >= maxMerchants) {
      throw new Error('merchant_limit');
    }

    return [...(merchants ?? []), merchant.parse({ ...change.value, id })];
  }

  const current = requireMerchant(merchants, change.merchantId);
  const rows = merchants ?? [];

  switch (change.kind) {
    case 'edit':
      return rows.map((row) => (row === current ? merchant.parse({ ...row, ...change.changes }) : row));
    case 'archive':
    case 'restore':
      return rows.map((row) =>
        row === current ? { ...row, archived: change.kind === 'archive' ? true : undefined } : row,
      );
    case 'merge':
      return mergeMerchantRecords(rows, current, requireMerchant(rows, change.intoMerchantId, true));
  }
}

function mergeMerchantRecords(rows: readonly Merchant[], source: Merchant, target: Merchant): Merchant[] {
  if (source === target) {
    throw new Error('merchant_conflict');
  }

  const aliases = distinct(
    [target.name, ...(target.aliases ?? []), source.name, ...(source.aliases ?? [])],
    normalizedItemName,
  ).slice(1);
  const identifications = distinct(
    [...(target.identifications ?? []), ...(source.identifications ?? [])],
    identificationKey,
  );

  if (aliases.length > 8 || identifications.length > 8) {
    throw new Error('merchant_limit');
  }

  return rows.map((row) => {
    if (row === source) {
      return { ...row, archived: true };
    }

    if (row === target) {
      return {
        ...row,
        aliases: aliases.length ? aliases : undefined,
        identifications: identifications.length ? identifications : undefined,
      };
    }

    return row;
  });
}

export const merchantMatchReason = z.enum(['shared_identification', 'name', 'alias']);
export type MerchantMatch = {
  automatic?: string;
  suggestions: { merchantId: string; reason: z.infer<typeof merchantMatchReason> }[];
};

export function merchantMatcher(merchants: readonly Merchant[] = []) {
  const ids = new Map<string, Set<string>>();
  const names = new Map<string, Map<string, 'name' | 'alias'>>();

  for (const row of merchants) {
    if (row.archived) {
      continue;
    }

    for (const identifier of row.identifications ?? []) {
      if (isRfc(identifier) && genericRfc.has(identifier.number)) {
        continue;
      }

      const key = identificationKey(identifier);
      const matches = ids.get(key) ?? new Set<string>();

      matches.add(row.id);
      ids.set(key, matches);
    }

    for (const name of [row.name, ...(row.aliases ?? [])]) {
      const key = normalizedItemName(name);
      const matches = names.get(key) ?? new Map<string, 'name' | 'alias'>();

      if (!matches.has(row.id)) {
        matches.set(row.id, name === row.name ? 'name' : 'alias');
      }

      names.set(key, matches);
    }
  }

  return (evidence: { identification?: MerchantIdentification; name?: string }): MerchantMatch => {
    const exact = evidence.identification && ids.get(identificationKey(evidence.identification));
    const byName = names.get(normalizedItemName(evidence.name ?? ''));
    const suggestions: MerchantMatch['suggestions'] = [];

    if (exact?.size === 1) {
      return { automatic: [...exact][0], suggestions };
    }

    for (const merchantId of exact ?? []) {
      suggestions.push({ merchantId, reason: 'shared_identification' });
    }
    for (const [merchantId, reason] of byName ?? []) {
      if (!exact?.has(merchantId)) {
        suggestions.push({ merchantId, reason });
      }
    }

    return { suggestions };
  };
}

export function merchantExpenseMatch(match: ReturnType<typeof merchantMatcher>, name: string, issuer?: MerchantIssuer) {
  const result = match({
    name: issuer?.name ?? name,
    ...(issuer && { identification: { country: 'MX', type: 'RFC', number: issuer.rfc } }),
  });

  if (result.automatic || !issuer?.name || normalizedItemName(issuer.name) === normalizedItemName(name)) {
    return result;
  }

  return {
    suggestions: distinct([...result.suggestions, ...match({ name }).suggestions], ({ merchantId }) => merchantId),
  };
}

export type MerchantExpense = {
  id: string;
  date: string;
  label: string;
  currency: Currency;
  amountMinor: string;
  merchantId?: string;
  voided?: boolean;
  issuer?: MerchantIssuer;
  items?: readonly { name: string; quantity: string; amountMinor: string }[];
};
export const merchantPeriod = z
  .strictObject({
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
  })
  .refine(({ from, to }) => !from || !to || from <= to);

export const merchantReportTotals = z.strictObject({
  merchantId: z.uuid().nullable(),
  currency,
  amountMinor: signedTotalMinor,
  purchases: z.number().int().nonnegative(),
  withoutItemsMinor: signedTotalMinor,
  months: z.array(z.strictObject({ month: z.string().length(7), amountMinor: signedTotalMinor })),
  items: z.array(
    z.strictObject({ name: merchantName, quantityThousandths: signedTotalMinor, amountMinor: signedTotalMinor }),
  ),
});

export function merchantReports(
  expenses: readonly MerchantExpense[],
  { from, to }: z.infer<typeof merchantPeriod> = {},
) {
  type Item = { name: string; quantity: bigint; amount: bigint };
  type Totals = {
    merchantId: string | null;
    currency: Currency;
    amount: bigint;
    count: number;
    without: bigint;
    months: Map<string, bigint>;
    items: Map<string, Item>;
  };
  const groups = new Map<string, Totals>();

  for (const entry of expenses) {
    if (entry.voided || (from && entry.date < from) || (to && entry.date > to)) {
      continue;
    }

    const key = JSON.stringify([entry.merchantId, entry.currency]);
    const group = groups.get(key) ?? {
      merchantId: entry.merchantId ?? null,
      currency: entry.currency,
      amount: 0n,
      count: 0,
      without: 0n,
      months: new Map(),
      items: new Map(),
    };
    const amount = BigInt(entry.amountMinor);
    const month = entry.date.slice(0, 7);

    group.amount += amount;
    group.count++;
    group.without += amount;
    group.months.set(month, (group.months.get(month) ?? 0n) + amount);

    for (const item of entry.items ?? []) {
      const name = normalizedItemName(item.name);
      const total = group.items.get(name) ?? { name: item.name, quantity: 0n, amount: 0n };

      total.quantity += quantityThousandths(item.quantity);
      total.amount += BigInt(item.amountMinor);
      group.without -= BigInt(item.amountMinor);
      group.items.set(name, total);
    }

    groups.set(key, group);
  }

  return [...groups.values()].map((group) => ({
    merchantId: group.merchantId,
    currency: group.currency,
    amountMinor: group.amount.toString(),
    purchases: group.count,
    withoutItemsMinor: group.without.toString(),
    months: [...group.months]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([month, amount]) => ({ month, amountMinor: amount.toString() })),
    items: [...group.items.values()].map(({ name, quantity, amount }) => ({
      name,
      quantityThousandths: quantity.toString(),
      amountMinor: amount.toString(),
    })),
  }));
}
