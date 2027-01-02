import {
  canonicalFinanceInput,
  importAccountReviewLabel,
  importReconciliationTarget,
  ownerRfc,
  sha256,
} from '@nive/finance';
import { z } from 'zod';

import { importBatchInput } from './import-plan';

const invoiceLinkLimit = 2_000;

const invoiceTarget = importReconciliationTarget.omit({ transfer: true, amountMinor: true }).extend({
  accountId: z.uuid(),
  accountName: importAccountReviewLabel,
  amountMinor: importReconciliationTarget.shape.amountMinor.unwrap(),
  hasInvoice: z.boolean(),
});

function invoiceRows({ groups }: z.output<typeof importBatchInput>) {
  return groups.flatMap(({ account, budgets, rows }) => rows.map((row) => ({ account, budgets, row })));
}

const invoicePart = z
  .strictObject({ batch: importBatchInput, targets: z.array(invoiceTarget).min(1).max(invoiceLinkLimit) })
  .refine(({ batch, targets }) => {
    const rows = invoiceRows(batch);

    return (
      rows.length === targets.length &&
      rows.every(
        ({ account, budgets, row }, index) =>
          account &&
          'id' in account &&
          account.id === targets[index].accountId &&
          !budgets.length &&
          row.kind === 'expense' &&
          row.cfdi?.type === 'standalone' &&
          row.source.format === 'cfdi' &&
          Boolean(row.source.reference),
      )
    );
  });

export const linkInvoicesCommand = z
  .strictObject({
    kind: z.literal('link-invoices'),
    ownerRfc,
    parts: z
      .array(invoicePart)
      .min(1)
      .max(Math.ceil(invoiceLinkLimit / 8)),
  })
  .refine(({ parts }) => {
    const requestIds = new Set(parts.map(({ batch }) => batch.requestId));
    const targets = parts.flatMap((part) => part.targets.map(({ id }) => id));
    const folios = parts.flatMap(({ batch }) =>
      invoiceRows(batch).map(({ row }) => row.source.reference?.toLowerCase()),
    );

    return (
      requestIds.size === parts.length &&
      targets.length <= invoiceLinkLimit &&
      new Set(targets).size === targets.length &&
      new Set(folios).size === folios.length
    );
  });

export type InvoiceCandidate = z.output<typeof invoiceTarget>;
export type LinkInvoicesCommand = z.output<typeof linkInvoicesCommand>;

export const invoiceLinksReply = z.union([
  z.strictObject({ status: z.literal('applied'), linksSaved: z.int().positive() }),
  z.strictObject({
    status: z.literal('partially_applied'),
    linksSaved: z.int().positive(),
    errorCode: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  }),
]);

export function invoiceLinksDigest(command: LinkInvoicesCommand) {
  return sha256(canonicalFinanceInput(command));
}

export function invoiceLinkDescription(command: LinkInvoicesCommand, nextPart = 0) {
  const count = command.parts.slice(nextPart).reduce((total, { targets }) => total + targets.length, 0);

  return count === 1 ? 'Link 1 SAT invoice to an expense' : `Link ${count} SAT invoices to expenses`;
}
