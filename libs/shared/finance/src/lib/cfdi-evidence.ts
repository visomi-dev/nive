import { z } from 'zod';

import { currency, positiveMinor } from './accounts';
import { importSource } from './import-evidence';

export const ownerRfc = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/);

export const cfdiEvidence = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('pending') }),
  z.strictObject({
    type: z.literal('payment'),
    unsupportedCurrency: z.literal(true).optional(),
    allocations: z
      .array(
        z.strictObject({
          invoice: z.uuid().nullable(),
          currency: currency.nullable(),
          amountMinor: positiveMinor.nullable(),
        }),
      )
      .min(1)
      .max(50),
  }),
]);

export const pendingCfdiInvoice = z.strictObject({
  uuid: z.uuid(),
  accountId: z.uuid(),
  kind: z.enum(['income', 'expense']),
  date: z.iso.date(),
  currency,
  amountMinor: positiveMinor,
  note: z.string().max(140),
  category: z.string().min(1).max(80).nullable(),
  source: importSource,
  payments: z.array(
    z.strictObject({
      uuid: z.uuid(),
      row: importSource.shape.row.unwrap(),
      amountMinor: positiveMinor,
      movementId: z.uuid(),
      movementRevision: z.number().int().nonnegative().optional(),
    }),
  ),
});

export const cfdiLedgerFields = {
  ownerRfc: ownerRfc.optional(),
  pendingCfdi: z.array(pendingCfdiInvoice).max(1000).optional(),
};

export const ownerRfcWriteReference = z.strictObject({ setting: z.literal('owner_rfc') });
