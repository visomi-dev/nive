import { canonicalFinanceInput, formatMoney, reviewLine, sha256, type Ledger } from '@nive/finance';
import type { MembershipHead } from '@visomi-stack/shared-db';

import { financeFailure } from './finance-errors';
import { importApprovalDigest, runtimeImportPlanDigest, type ImportSelections } from './import-plan';
import { invoiceCandidate } from './invoice-batch-match';
import { invoiceLinkDescription, invoiceLinksDigest, type LinkInvoicesCommand } from './invoice-link-protocol';
import type { VaultLedger } from './vault-ledger';
import { prepareLedgerImport } from './vault-ledger-import';
import type { VaultLedgerSession } from './vault-ledger-session';
import type { Approve } from './vault-protocol';

export function invoiceLinkReviewLines(command: LinkInvoicesCommand, nextPart = 0) {
  return command.parts.slice(nextPart).flatMap((part) => reviewPart(part));
}

function reviewPart({ batch, targets }: LinkInvoicesCommand['parts'][number]) {
  return batch.groups
    .flatMap(({ rows }) => rows)
    .map((row, index) => {
      const target = targets[index];
      const amount = row.currency
        ? `${row.currency} ${formatMoney(target.amountMinor, row.currency)}`
        : target.amountMinor;
      const invoice = [row.date, reviewLine(row.note)].filter(Boolean).join(' · ');
      const expense = [target.date, amount, reviewLine(target.accountName), reviewLine(target.note)]
        .filter(Boolean)
        .join(' · ');

      return `Link SAT invoice (${invoice}) to expense (${expense}).`;
    });
}

function expenseFingerprint(entry: Ledger['movements'][number] | undefined) {
  return sha256(canonicalFinanceInput(entry ?? null));
}

async function invoiceConflicts(
  parts: LinkInvoicesCommand['parts'],
  ledger: Ledger,
  fingerprints: Record<string, string>,
) {
  const movements = new Map(ledger.movements.map((entry) => [entry.id, entry]));
  const activeAccounts = new Set(ledger.accounts.filter(({ archived }) => !archived).map(({ id }) => id));
  const lines: string[] = [];

  for (const part of parts) {
    const proposed = reviewPart(part);

    for (const [index, { id, accountId }] of part.targets.entries()) {
      const entry = movements.get(id);
      const accountAvailable = activeAccounts.has(accountId);
      const fingerprint = await expenseFingerprint(entry);

      if (!accountAvailable || fingerprints[id] !== fingerprint) {
        lines.push(
          accountAvailable
            ? 'This expense changed since you reviewed it. Your invoice link is still waiting for review.'
            : 'This expense’s account is no longer available. Your invoice link is still waiting for review.',
          `Current expense: ${entry && !entry.voided ? reviewLine(entry.movement) : 'Unavailable'}`,
          `Your proposed change: ${proposed[index]}`,
        );
      }
    }
  }

  return lines;
}

type InvoiceLedger = Pick<VaultLedger, 'readPersonalSnapshot' | 'writeObject' | 'applyImport'>;

export async function applyInvoiceLinkParts(
  command: LinkInvoicesCommand,
  vault: InvoiceLedger,
  head: MembershipHead,
  { nextPart, signal, fingerprints }: { nextPart: number; signal: AbortSignal; fingerprints?: Record<string, string> },
) {
  let linksSaved = command.parts.slice(0, nextPart).reduce((total, { targets }) => total + targets.length, 0);

  try {
    for (const part of command.parts.slice(nextPart)) {
      signal.throwIfAborted();

      await applyInvoiceLinkPart(command.ownerRfc, part, vault, head, fingerprints);

      linksSaved += part.targets.length;
    }
  } catch (error) {
    if (!linksSaved) {
      throw error;
    }

    return {
      status: 'partially_applied' as const,
      linksSaved,
      errorCode: signal.aborted ? 'cancelled' : financeFailure(error).error,
    };
  }

  return { status: 'applied' as const, linksSaved };
}

async function applyInvoiceLinkPart(
  ownerRfc: string,
  part: LinkInvoicesCommand['parts'][number],
  vault: InvoiceLedger,
  head: MembershipHead,
  fingerprints?: Record<string, string>,
) {
  const { batch, targets } = part;
  const prepared = await prepareLedgerImport(vault, head, batch, {
    readOnly: true,
    expectedOwnerRfc: ownerRfc,
    rejectRecordedCfdi: true,
    validate:
      fingerprints &&
      (async ({ ledger }) => {
        const conflicts = await invoiceConflicts([part], ledger, fingerprints);

        if (conflicts.length) {
          throw new Error('plan_changed');
        }
      }),
  });

  if (prepared.status !== 'prepared') {
    throw new Error('plan_changed');
  }

  const { plan } = prepared;
  const selections: ImportSelections = {};
  const currentTargets = new Map(plan.targets.map((target) => [target.id, target]));
  const byGroup = batch.groups.map(({ rows }, index) => {
    const offset = batch.groups.slice(0, index).reduce((total, group) => total + group.rows.length, 0);

    return targets.slice(offset, offset + rows.length);
  });

  for (const entry of plan.rows) {
    const { group, row } = entry.position;
    const target = byGroup[group - 1][row - 1];
    const fresh = invoiceCandidate(plan, entry, target.id, currentTargets.get(target.id));

    if (!fresh || canonicalFinanceInput(fresh) !== canonicalFinanceInput(target)) {
      throw new Error('plan_changed');
    }

    selections[`group_${group}_row_${row}`] = `link_${entry.candidateIds.indexOf(target.id) + 1}`;
  }

  const planDigest = await runtimeImportPlanDigest(plan);
  const digest = await importApprovalDigest(planDigest, selections);
  const result = await vault.applyImport(head, plan, digest, selections);

  if (result.status !== 'applied' && result.status !== 'already_applied') {
    throw new Error('plan_changed');
  }
}

async function readInvoiceLinkProgress(command: LinkInvoicesCommand, replica: VaultLedger, id?: string) {
  if (!id) {
    return { nextPart: 0 };
  }

  const { header, payload } = await replica.changes.get(id);

  if (header.state !== 'to_review' || header.invoiceParts?.total !== command.parts.length) {
    throw new Error('change_unknown');
  }

  if (!payload.invoiceTargets) {
    throw new Error('change_unavailable');
  }

  return { nextPart: header.invoiceParts.next, fingerprints: payload.invoiceTargets };
}

async function keepInvoiceLinks(command: LinkInvoicesCommand, replica: VaultLedger, ledger: Ledger) {
  const movements = new Map(ledger.movements.map((entry) => [entry.id, entry]));
  const targets = command.parts.flatMap((part) => part.targets);
  const entries = await Promise.all(
    targets.map(async ({ id }) => {
      const fingerprint = await expenseFingerprint(movements.get(id));

      return [id, fingerprint] as const;
    }),
  );
  const fingerprints = Object.fromEntries(entries);
  const id = await replica.changes.start({
    command,
    guards: [],
    generatedIds: [],
    description: invoiceLinkDescription(command),
    invoiceTargets: fingerprints,
  });

  return { id, fingerprints };
}

export async function runInvoiceLinkCommand(
  command: LinkInvoicesCommand,
  session: VaultLedgerSession,
  approve?: Approve,
) {
  const { intent, signal } = session;

  if (!approve) {
    return { status: 'declined' };
  }

  if (!intent) {
    throw new Error('invalid');
  }

  const { replica, membership } = await session.load();
  const progress = await readInvoiceLinkProgress(command, replica, intent.id);
  const { nextPart } = progress;
  const { ledger } = await replica.readPersonalSnapshot();
  let { fingerprints } = progress;

  if (fingerprints) {
    const review = await invoiceConflicts(command.parts.slice(nextPart), ledger, fingerprints);

    if (review.length) {
      return { status: 'change_conflict' as const, review };
    }
  }

  const digest = await invoiceLinksDigest(command);
  const approved = await approve(digest, signal, undefined, invoiceLinkReviewLines(command, nextPart));

  signal.throwIfAborted();

  if (!approved) {
    return { status: 'declined' };
  }

  if (approved !== digest) {
    throw new Error('plan_changed');
  }

  await replica.requireNoPendingWrite();

  if (!intent.id) {
    const saved = await keepInvoiceLinks(command, replica, ledger);

    intent.id = saved.id;
    fingerprints = saved.fingerprints;
  }

  return applyInvoiceLinkParts(command, replica, membership.head, { nextPart, signal, fingerprints });
}
