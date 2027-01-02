import { bootstrapListing, changePlanListing, localCalendarDate, reviewLine, type Ledger } from '@nive/finance';

import { importReview, runtimeImportPlanDigest, selectImportDecisions } from './import-plan';
import { changedEntryReview } from './vault-change-details';
import { invoiceLinkReviewLines } from './vault-invoice-links';
import { isReappliedChangeStatus, type ChangeCommand, type RetainedCommand } from './vault-change-protocol';
import { changeApprovalDigest, VaultChanges, type ChangeIntent } from './vault-changes';
import { runVaultRuntimeCommand } from './vault-command';
import { debtPaymentReviewContext } from './vault-import';
import { runUseMine } from './vault-use-mine';
import type { VaultLedgerSession } from './vault-ledger-session';
import { localVaultLockState, type Approve } from './vault-protocol';
import type { RuntimeCustody } from './vault-custody';
import type { FileVaultStorage } from './vault-storage';

export async function readPendingBatchStatus(storage: FileVaultStorage, custody?: RuntimeCustody) {
  if (custody?.vault.state !== 'ready') {
    throw new Error(localVaultLockState(storage));
  }

  const operationId = storage.pendingOperationId;
  const retained = await (operationId && new VaultChanges(storage, custody).tracks(operationId));

  if (retained) {
    return { status: 'kept_change_pending' };
  }

  return operationId ? { status: 'pending_batch', operationId } : { status: 'no_pending_batch' };
}

function prepareReplay(command: RetainedCommand, revision: number, ledger?: Ledger): RetainedCommand {
  switch (command.kind) {
    case 'finance-write':
      return { kind: 'apply-plan', plan: { requestId: command.requestId, operations: [command.operation] } };
    case 'apply-plan': {
      const { plan } = command;

      if (!('batch' in plan)) {
        return command;
      }

      const debtPaymentContext =
        ledger && plan.batch.paymentsInCurrentBalance
          ? debtPaymentReviewContext(ledger, plan, plan.accounts, localCalendarDate())
          : plan.debtPaymentContext;

      return { ...command, plan: { ...plan, baseRevision: revision, debtPaymentContext } };
    }
    case 'household-write':
    case 'merchant-write':
      return { ...command, requireApproval: true };
    default:
      return command;
  }
}

function reviewLines(command: RetainedCommand, invoiceNext?: number): string[] {
  if (command.kind === 'link-invoices') {
    return invoiceLinkReviewLines(command, invoiceNext);
  }

  if (command.kind === 'bootstrap') {
    return bootstrapListing(command.plan);
  }

  if (command.kind === 'apply-plan') {
    return 'batch' in command.plan
      ? importReview(selectImportDecisions(command.plan, command.importSelections)).listing
      : changePlanListing(command.plan);
  }

  if (command.kind === 'household-write') {
    return command.operations.map(reviewLine);
  }

  if (command.kind === 'household-import') {
    return command.rows.map(reviewLine);
  }

  if (command.kind === 'merchant-write') {
    return [reviewLine(command.change)];
  }

  return [];
}

function requireCompleteInvoiceReplay(result: Awaited<ReturnType<typeof runVaultRuntimeCommand>>) {
  if (result.status === 'partially_applied' && 'errorCode' in result && typeof result.errorCode === 'string') {
    throw new Error(result.errorCode);
  }
}

function acceptedApproval(accepted: string | undefined, digest: string) {
  if (accepted && accepted !== digest) {
    throw new Error('plan_changed');
  }

  return accepted === digest;
}

async function hasSavedBalanceImport(command: RetainedCommand, ledger?: Ledger) {
  if (command.kind !== 'apply-plan' || !('batch' in command.plan) || !command.plan.batch.paymentsInCurrentBalance) {
    return false;
  }

  const { plan, importSelections } = command;
  const receipt = ledger?.imports.find(({ id }) => id === plan.batch.requestId);

  if (!receipt) {
    return false;
  }

  const digest = await runtimeImportPlanDigest(selectImportDecisions(plan, importSelections));

  if (receipt.finalPlanDigest !== digest) {
    throw new Error('import_conflict');
  }

  return true;
}

export async function discardRetainedChange(
  id: string,
  storage: FileVaultStorage,
  custody: RuntimeCustody | undefined,
  signal: AbortSignal,
  approve?: Approve,
) {
  if (!approve) {
    throw new Error('change_approval_required');
  }

  const changes = new VaultChanges(storage, custody);
  const list = await changes.list();
  const selected = list.changes.find((row) => row.id === id);

  if (!selected) {
    throw new Error('change_missing');
  }

  if (selected.state === 'locked') {
    throw new Error('locked');
  }

  const saved = await (selected.state === 'unavailable' ? undefined : changes.get(id));
  const nextInvoicePart = saved?.header.invoiceParts?.next;
  const lines = saved
    ? [
        `Discard this change: ${selected.description ?? saved.payload.description}`,
        ...reviewLines(prepareReplay(saved.payload.command, 0), nextInvoicePart),
      ]
    : ['Discard this encrypted change. This device can no longer open its contents.'];

  if (saved?.header.state === 'unknown') {
    lines.unshift('This change may already be saved. Discarding removes the copy on this device.');
  }

  const digest = await changeApprovalDigest('discard', id, lines);
  const accepted = await approve(digest, signal, undefined, lines);

  signal.throwIfAborted();

  if (!accepted) {
    return { status: 'declined' };
  }

  if (accepted !== digest) {
    throw new Error('plan_changed');
  }

  await changes.discard(id);

  return { status: 'change_discarded' };
}

export async function runRetainedChange(
  { id, useMine }: Extract<ChangeCommand, { kind: 'changes-reapply' }>,
  load: (intent?: ChangeIntent) => VaultLedgerSession,
  household: boolean,
  approve?: Approve,
) {
  if (!approve) {
    throw new Error('change_approval_required');
  }

  const session = load();
  const { signal } = session;
  const { replica } = await session.load();

  await replica.changes.get(id);

  await replica.sync(false, true);

  const saved = await replica.changes.get(id).catch((error: unknown) => {
    if (error instanceof Error && error.message === 'change_missing') {
      return undefined;
    }

    throw error;
  });

  if (!saved) {
    return { status: 'already_applied' };
  }

  const { header, payload } = saved;

  if (header.state !== 'to_review') {
    throw new Error('change_unknown');
  }

  const snapshot = await (household ? replica.readHousehold() : replica.readPersonalSnapshot());

  if (!snapshot) {
    throw new Error('change_unavailable');
  }

  const revision = snapshot.revision;
  const review = changedEntryReview(payload.guards, 'ledger' in snapshot ? snapshot.ledger : snapshot.value);
  const personal = 'ledger' in snapshot ? snapshot.ledger : undefined;
  const command = prepareReplay(payload.command, revision, personal);

  if (review.length) {
    return useMine
      ? runUseMine(id, { payload, command, household }, load, approve, reviewLines(command))
      : {
          status: 'change_conflict' as const,
          review: [
            ...review,
            'To review replacing the entry, run reapply with --use-mine or call nive_reapply_change with useMine: true.',
          ],
        };
  }

  const intent = { ...payload, id };
  const replaySession = load(intent);
  const description = replica.changes.description(payload, header);
  const heading = `Apply this change again: ${description}`;
  const acknowledge = ['This change is already saved. Remove the copy waiting for review?', description];
  const alreadySaved = await hasSavedBalanceImport(payload.command, personal);
  let showedReview = false;
  const confirm: Approve = (digest, lifetime, householdReview, financeReview) => {
    showedReview = true;

    if (householdReview) {
      return approve(digest, lifetime, {
        ...householdReview,
        summaryLines: [heading, ...(householdReview.summaryLines ?? [])],
      });
    }

    const lines = alreadySaved ? acknowledge : [heading, ...(financeReview ?? reviewLines(command))];

    return approve(digest, lifetime, undefined, lines);
  };

  if (command.kind === 'prepare-import') {
    const digest = await changeApprovalDigest('reapply', id, [heading]);
    const accepted = await confirm(digest, signal);

    signal.throwIfAborted();

    if (!acceptedApproval(accepted, digest)) {
      return { status: 'declined' };
    }
  }

  const result = await runVaultRuntimeCommand(command, replaySession, household, undefined, confirm);

  requireCompleteInvoiceReplay(result);

  if (isReappliedChangeStatus(result.status)) {
    if (!showedReview) {
      const digest = await changeApprovalDigest('acknowledge', id, acknowledge);
      const accepted = await approve(digest, signal, undefined, acknowledge);

      signal.throwIfAborted();

      if (!acceptedApproval(accepted, digest)) {
        return { status: 'declined' };
      }
    }

    await replica.changes.discard(id);
  }

  return result;
}
