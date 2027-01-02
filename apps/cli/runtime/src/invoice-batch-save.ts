import { safeTerminalText } from '@nive/finance';

import { readInvoiceBatch } from './invoice-batch';
import { invoiceGroup, matchInvoiceBatch, type InvoiceBatchReview, type InvoiceVault } from './invoice-batch-match';
import { invoiceBatchFailure, type InvoiceLink } from './invoice-batch-review';
import { invoiceBatchCopy } from './invoice-batch-review-copy';
import { invoiceLinksDigest, linkInvoicesCommand } from './invoice-link-protocol';
import type { InvoiceOriginals } from './invoice-originals';
import { approveReviewedPlan, callVault, type CallPersonalVault, type ReportBatch } from './vault-socket';

const maxGroupsPerPlan = 8;

export async function reviewInvoiceBatch(
  path: string,
  options: { directory: string; signal: AbortSignal; invoke?: CallPersonalVault; originals?: InvoiceOriginals },
) {
  const { directory, signal, invoke = callVault, originals } = options;
  const batch = await readInvoiceBatch(path, directory, signal, invoke, Boolean(originals));
  const vault = { directory, signal, invoke, ownerRfc: batch.ownerRfc };
  const review = await matchInvoiceBatch(batch, vault);

  return { vault, review };
}

export async function saveInvoiceBatch(
  { review, vault }: { review: InvoiceBatchReview; vault: InvoiceVault },
  confirmed: readonly InvoiceLink[],
  originals?: InvoiceOriginals,
  reportBatch?: ReportBatch,
) {
  const byAccount = new Map<string, InvoiceLink[]>();
  const links: { folio: string; movementId: string }[] = [];
  let originalsSaved = false;

  for (const link of confirmed) {
    const group = byAccount.get(link.target.accountId) ?? [];

    group.push(link);
    byAccount.set(link.target.accountId, group);
  }

  function result() {
    return {
      counts: review.counts,
      period: review.period,
      totals: review.totals,
      links,
      linksSaved: links.length,
      problems: review.problems
        .filter(({ problem }) => problem !== 'ignored')
        .slice(0, 20)
        .map(({ fileName, problem }) => ({ fileName: safeTerminalText(fileName), problem })),
      originalsSaved,
      ...(originalsSaved ? {} : { originalsMessage: invoiceBatchCopy().originals }),
    };
  }

  if (confirmed.length) {
    const groups = [...byAccount];
    const parts = [];

    for (let offset = 0; offset < groups.length; offset += maxGroupsPerPlan) {
      const part = groups.slice(offset, offset + maxGroupsPerPlan);

      parts.push({
        batch: {
          requestId: crypto.randomUUID(),
          groups: part.map(([id, entries]) =>
            invoiceGroup(
              id,
              entries.map(({ invoice }) => invoice),
            ),
          ),
        },
        targets: part.flatMap(([, entries]) => entries.map(({ target }) => target)),
      });
    }

    const command = linkInvoicesCommand.parse({ kind: 'link-invoices', ownerRfc: vault.ownerRfc, parts });
    const digest = await invoiceLinksDigest(command);
    const applied = await vault.invoke(
      vault.directory,
      command,
      vault.signal,
      async (notice) => approveReviewedPlan(notice, digest),
      reportBatch,
    );

    if (!('linksSaved' in applied)) {
      throw new Error('plan_changed');
    }

    const ordered = groups.flatMap(([, entries]) => entries);

    links.push(
      ...ordered
        .slice(0, applied.linksSaved)
        .map(({ invoice, target }) => ({ folio: invoice.folio, movementId: target.id })),
    );

    if (applied.status === 'partially_applied') {
      return {
        status: 'partially_applied' as const,
        ...result(),
        ...(applied.errorCode === 'cancelled'
          ? { error: 'cancelled' }
          : invoiceBatchFailure(new Error(applied.errorCode))),
      };
    }
  }

  if (originals) {
    try {
      await keepOriginals(originals, review.invoices, links, vault.signal);

      originalsSaved = true;
    } catch {
      return {
        status: 'originals_failed' as const,
        ...result(),
        ...invoiceBatchFailure(new Error('sat_originals_failed')),
      };
    }
  }

  return { status: 'applied' as const, ...result() };
}

async function keepOriginals(
  originals: InvoiceOriginals,
  invoices: InvoiceBatchReview['invoices'],
  links: { folio: string; movementId: string }[],
  signal: AbortSignal,
) {
  const movements = new Map(links.map(({ folio, movementId }) => [folio, movementId]));

  for (const { folio, bytes } of invoices) {
    if (bytes) {
      signal.throwIfAborted();

      await originals.keep({ folio, bytes, movementId: movements.get(folio) }, signal);
    }
  }
}
