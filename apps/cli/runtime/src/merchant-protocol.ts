import {
  currency,
  maxMerchantLinks,
  merchant,
  merchantChange,
  merchantMatchReason,
  merchantName,
  merchantReportTotals,
  positiveMinor,
} from '@nive/finance';
import { z } from 'zod';

export const merchantReadFilters = {
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  currency: currency.optional(),
  offset: z.int().min(0).max(50_000).optional(),
};
export const listMerchantSelection = z.strictObject({
  ...merchantReadFilters,
  includeArchived: z.boolean().optional(),
});
export const getMerchantSelection = z.strictObject({
  ...merchantReadFilters,
  merchantId: z.uuid(),
  includeIdentificationNumbers: z.boolean().optional(),
});
export const reviewMerchantSelection = z.strictObject(merchantReadFilters);
const merchantRead = z.discriminatedUnion('query', [
  listMerchantSelection.extend({ query: z.literal('list') }),
  getMerchantSelection.extend({ query: z.literal('show') }),
  reviewMerchantSelection.extend({ query: z.literal('suggestions') }),
]);

export const readMerchantCommand = z.strictObject({ kind: z.literal('merchant-read'), read: merchantRead });
export const writeMerchantCommand = z.strictObject({
  kind: z.literal('merchant-write'),
  requestId: z.uuid(),
  change: merchantChange,
  requireApproval: z.literal(true).optional(),
});
export type MerchantCommand = z.infer<typeof readMerchantCommand | typeof writeMerchantCommand>;
export type MerchantRead = z.infer<typeof merchantRead>;

export function requireMerchantLinkLimit(links: unknown) {
  if (Array.isArray(links) && links.length > maxMerchantLinks) {
    throw new Error('merchant_link_limit');
  }
}

const summary = merchantReportTotals.omit({ months: true, items: true });
const publicMerchant = merchant.omit({ identifications: true }).extend({
  identifications: z
    .array(z.strictObject({ country: z.string().length(2), type: z.string().max(24) }))
    .max(8)
    .optional(),
});
const visibleExpense = z.strictObject({
  id: z.uuid(),
  date: z.iso.date(),
  label: z.string().max(140),
  currency,
  amountMinor: positiveMinor,
  voided: z.boolean().optional(),
});

export const merchantReply = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('merchants'),
    merchants: z.array(publicMerchant.extend({ totals: z.array(summary) })),
    noMerchant: z.array(summary),
  }),
  z.strictObject({
    status: z.literal('merchant'),
    merchant: publicMerchant.extend({
      identifications: z
        .array(
          z.strictObject({
            country: z.string().length(2),
            type: z.string().max(24),
            number: z.string().max(64).optional(),
          }),
        )
        .max(8)
        .optional(),
    }),
    totals: z.array(merchantReportTotals),
    expenses: z.array(visibleExpense).max(100),
    nextOffset: z.int().optional(),
  }),
  z.strictObject({
    status: z.literal('merchant_suggestions'),
    suggestions: z
      .array(
        visibleExpense.extend({
          matches: z.array(
            z.strictObject({
              merchantId: z.uuid(),
              name: merchantName,
              reason: merchantMatchReason.or(z.literal('unique_identification')),
            }),
          ),
        }),
      )
      .max(100),
    nextOffset: z.int().optional(),
  }),
  z.strictObject({
    status: z.literal(['merchant_saved', 'merchant_already_applied', 'merchant_declined']),
    merchantId: z.uuid().optional(),
  }),
]);
export type MerchantReply = z.infer<typeof merchantReply>;
