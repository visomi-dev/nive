import { z } from 'zod';

import { currency, positiveMinor } from './accounts';
import { importSource } from './import-evidence';
import type { Ledger, movementRecord } from './ledger';

export const ownerRfc = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/);

export const merchantIssuer = z.strictObject({ rfc: ownerRfc, name: z.string().trim().min(1).max(140).optional() });

export const maxCfdiAllocations = 50;

export const cfdiEvidence = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('standalone') }),
  z.strictObject({ type: z.literal('pending') }),
  z.strictObject({
    type: z.literal('payment'),
    counterparty: z.strictObject({ rfc: ownerRfc, name: z.string().trim().min(1).max(140).optional() }).optional(),
    operationReference: importSource.shape.reference,
    unmatchableReference: z.literal(true).optional(),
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
      .max(maxCfdiAllocations),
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
  merchantIssuer: merchantIssuer.optional(),
  payments: z.array(
    z.strictObject({
      uuid: z.uuid(),
      row: importSource.shape.row.unwrap(),
      date: z.iso.date(),
      amountMinor: positiveMinor,
      movementId: z.uuid().optional(),
    }),
  ),
});

export const cfdiLedgerFields = {
  ownerRfc: ownerRfc.optional(),
  pendingCfdi: z.array(pendingCfdiInvoice).max(1000).optional(),
};

export const ownerRfcWriteReference = z.strictObject({ setting: z.literal('owner_rfc') });

export const cfdiLedgerVersion = 4;

export function hasCfdiData({ ownerRfc: savedRfc, pendingCfdi, history, imports }: Ledger): boolean {
  return (
    savedRfc !== undefined ||
    pendingCfdi !== undefined ||
    (history?.some(({ results }) => results.some((result) => 'setting' in result)) ?? false) ||
    imports.some(({ rowOutcomes }) =>
      rowOutcomes?.some(({ outcome }) => outcome === 'pending' || outcome === 'settled' || outcome === 'deferred'),
    )
  );
}

export function releaseCfdiPaymentLink(
  ledger: Ledger,
  current: z.infer<typeof movementRecord>,
  updated: z.infer<typeof movementRecord>,
) {
  const before = current.movement;
  const after = updated.movement;

  if (
    !ledger.pendingCfdi ||
    (!updated.voided &&
      before.amountMinor === after.amountMinor &&
      before.date === after.date &&
      before.accountId === after.accountId &&
      before.kind === after.kind &&
      before.note === after.note)
  ) {
    return;
  }

  return {
    pendingCfdi: ledger.pendingCfdi.map((invoice) =>
      invoice.payments.some(({ movementId }) => movementId === current.id)
        ? {
            ...invoice,
            payments: invoice.payments.map((payment) => {
              const { movementId, ...settlement } = payment;

              return movementId === current.id ? settlement : payment;
            }),
          }
        : invoice,
    ),
  };
}
