import { canonicalFinanceInput, safeTerminalText } from '@nive/finance';

import { importApprovalDigest, runtimeImportPlanDigest, type ImportSelections } from './import-plan';
import { readInvoiceBatch } from './invoice-batch';
import {
  invoiceCandidate,
  invoiceGroup,
  matchInvoiceBatch,
  prepareInvoiceGroups,
  type InvoiceBatchReview,
  type InvoiceVault,
} from './invoice-batch-match';
import { invoiceBatchFailure, type InvoiceLink } from './invoice-batch-review';
import { invoiceBatchCopy } from './invoice-batch-review-copy';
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

  try {
    const groups = [...byAccount];

    for (let offset = 0; offset < groups.length; offset += maxGroupsPerPlan) {
      const part = groups.slice(offset, offset + maxGroupsPerPlan);
      const selected = part.flatMap(([, entries]) => entries);

      await applyLinks(vault, part, reportBatch);

      links.push(...selected.map(({ invoice, target }) => ({ folio: invoice.folio, movementId: target.id })));
    }
  } catch (error) {
    if (!links.length) {
      throw error;
    }

    return {
      status: 'partially_applied' as const,
      ...result(),
      ...(vault.signal.aborted ? { error: 'cancelled' } : invoiceBatchFailure(error)),
    };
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

async function applyLinks(vault: InvoiceVault, groups: [string, InvoiceLink[]][], reportBatch?: ReportBatch) {
  const prepared = await prepareInvoiceGroups(
    vault,
    groups.map(([id, entries]) =>
      invoiceGroup(
        id,
        entries.map(({ invoice }) => invoice),
      ),
    ),
    { rejectRecordedCfdi: true },
  );

  if (prepared.status !== 'prepared' || !('plan' in prepared)) {
    throw new Error('plan_changed');
  }

  const { plan } = prepared;
  const selections: ImportSelections = {};
  const targets = new Map(plan.targets.map((target) => [target.id, target]));

  for (const entry of plan.rows) {
    const { group, row } = entry.position;
    const { target } = groups[group - 1][1][row - 1];
    const fresh = invoiceCandidate(plan, entry, target.id, targets.get(target.id));

    if (!fresh || canonicalFinanceInput(fresh) !== canonicalFinanceInput(target)) {
      throw new Error('plan_changed');
    }

    selections[`group_${group}_row_${row}`] = `link_${entry.candidateIds.indexOf(target.id) + 1}`;
  }

  const draftDigest = await runtimeImportPlanDigest(plan);
  const digest = await importApprovalDigest(draftDigest, selections);
  const applied = await vault.invoke(
    vault.directory,
    { kind: 'apply-plan', plan, importSelections: selections },
    vault.signal,
    async (notice) => approveReviewedPlan(notice, digest),
    reportBatch,
  );

  if (applied.status !== 'applied' && applied.status !== 'already_applied') {
    throw new Error('plan_changed');
  }
}
