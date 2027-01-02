import {
  canonicalFinanceInput,
  entryWithoutRevision,
  movementRecord,
  reviewLine,
  reviewableEntryOverwrite,
  type FinanceOperation,
  type Ledger,
} from '@nive/finance';
import type { HouseholdLedger } from '@nive/household';

import { readHouseholdSession } from './household-ledger';
import { householdOperations, writeHouseholdCommand, type HouseholdOperation } from './household-protocol';
import { guardedEntry } from './vault-change-details';
import type { RetainedCommand } from './vault-change-protocol';
import { changeApprovalDigest, type ChangeGuard, type ChangeIntent, type ChangePayload } from './vault-changes';
import { runVaultRuntimeCommand } from './vault-command';
import type { VaultLedgerSession } from './vault-ledger-session';
import type { Approve } from './vault-protocol';

type Entry = ChangeGuard['before'];
type LedgerValue = Ledger | HouseholdLedger;
type Conflict = { guard: ChangeGuard; current?: Entry };

const same = (left: unknown, right: unknown) =>
  canonicalFinanceInput(left ?? null) === canonicalFinanceInput(right ?? null);

export function overwriteConflicts(guards: ChangeGuard[], ledger: LedgerValue): Conflict[] {
  return guards.flatMap((guard) => {
    const current = guardedEntry(ledger, guard);

    return same(current, guard.before) ? [] : [{ guard, current }];
  });
}

function referencesAvailable(entry: Entry, ledger: LedgerValue, active?: ReadonlySet<string>) {
  const movement = movementRecord.safeParse(entry).data?.movement;
  const accounts =
    movement?.kind === 'transfer'
      ? [movement.accountId, movement.destinationId]
      : [movement?.accountId ?? entry['accountId'], entry['fromAccountId'], entry['toAccountId']];
  const member = entry['payerId'] ?? entry['memberId'];

  return (
    accounts.every((id) => !id || ledger.accounts?.some((account) => account.id === id && !account.archived)) &&
    (typeof member !== 'string' || active?.has(member) === true)
  );
}

function unavailable({ guard, current }: Conflict, ledger: LedgerValue, active?: ReadonlySet<string>) {
  const proposed = guard.proposed;

  if (!current || current['voided']) {
    return 'This entry was removed or is unavailable.';
  }

  if ([guard.before, current, proposed].some((entry) => !(!entry || reviewableEntryOverwrite(entry)))) {
    return 'This entry has details that can’t be replaced here.';
  }

  if (!referencesAvailable(current, ledger, active) || (proposed && !referencesAvailable(proposed, ledger, active))) {
    return 'An account or member needed by this entry is unavailable.';
  }

  if ('expenses' in ledger && ledger.plannedPurchases?.some(({ expenseId }) => expenseId === guard.id)) {
    return 'This expense is linked to a planned purchase.';
  }

  return undefined;
}

function overwriteLines({ guard, current }: Conflict): string[] {
  const proposed = entryWithoutRevision(guard.proposed ?? undefined);
  const proposal = !proposed || guard.proposed?.['voided'] ? 'Remove this entry' : reviewLine(proposed);

  return [`Now: ${current ? reviewLine(entryWithoutRevision(current)) : 'Unavailable'}`, `Your change: ${proposal}`];
}

function financeOverwrite(operation: FinanceOperation, { guard, current }: Conflict): FinanceOperation | undefined {
  const proposed = movementRecord.safeParse(guard.proposed).data;
  const saved = movementRecord.safeParse(current).data;

  if (operation.kind === 'void_transaction' && proposed?.voided) {
    return operation;
  }

  if (operation.kind !== 'edit_transaction' || !proposed || proposed.movement.kind !== saved?.movement.kind) {
    return undefined;
  }

  const { movement, category } = proposed;
  const { amountMinor, accountId, date, note } = movement;

  return {
    ...operation,
    changes: {
      amountMinor,
      accountId,
      date,
      note,
      category: category ?? null,
      ...(movement.kind === 'transfer' && { destinationId: movement.destinationId }),
    },
  };
}

function householdOverwrite(operation: HouseholdOperation, { guard, current }: Conflict) {
  if (guard.proposed?.['voided'] && ['void-expense', 'void-contribution', 'void-transfer'].includes(operation.kind)) {
    return operation;
  }

  if (!guard.proposed || !current) {
    return undefined;
  }

  const { id: _id, voided: _voided, ...fields } = guard.proposed;

  switch (operation.kind) {
    case 'edit-expense':
      return householdOperations[operation.kind].safeParse({
        ...operation,
        changes: {
          ...fields,
          group: fields['group'] ?? null,
          account: fields['account'] ?? null,
          accountId: fields['accountId'] ?? null,
        },
      }).data;
    case 'edit-contribution':
    case 'edit-transfer':
      return overwriteHouseholdEntry(operation, current, fields);
    default:
      return undefined;
  }
}

function overwriteHouseholdEntry(
  operation: Extract<HouseholdOperation, { kind: 'edit-contribution' | 'edit-transfer' }>,
  current: Entry,
  fields: Record<string, unknown>,
) {
  if (current['note'] !== undefined && fields['note'] === undefined) {
    return undefined;
  }

  const changes =
    operation.kind === 'edit-contribution' ? { ...fields, accountId: fields['accountId'] ?? null } : fields;

  return householdOperations[operation.kind].safeParse({ ...operation, changes }).data;
}

function replaceOperations<T>(
  operations: T[],
  conflicts: Conflict[],
  idOf: (op: T) => unknown,
  transform: (op: T, conflict: Conflict) => T | undefined,
) {
  const pending = new Map(conflicts.map((conflict) => [conflict.guard.id, conflict]));
  const replaced = new Set<string>();
  const result: T[] = [];

  for (const op of operations) {
    const id = idOf(op);
    const conflict = typeof id === 'string' ? pending.get(id) : undefined;

    if (!conflict) {
      result.push(op);

      continue;
    }

    const updated = transform(op, conflict);

    if (!updated || replaced.has(conflict.guard.id)) {
      return undefined;
    }

    replaced.add(conflict.guard.id);
    result.push(updated);
  }

  return replaced.size === conflicts.length ? result : undefined;
}

function overwriteCommand(command: RetainedCommand, conflicts: Conflict[]): RetainedCommand | undefined {
  if (command.kind === 'apply-plan' && 'operations' in command.plan) {
    const operations = replaceOperations(
      command.plan.operations,
      conflicts,
      (op) => ('movementId' in op ? op.movementId : undefined),
      financeOverwrite,
    );

    return operations && { ...command, plan: { ...command.plan, operations } };
  }

  if (command.kind === 'household-write') {
    const operations = replaceOperations(
      command.operations,
      conflicts,
      (op) => ('id' in op ? op.id : undefined),
      householdOverwrite,
    );

    return operations && writeHouseholdCommand.parse({ ...command, operations, requireApproval: true });
  }

  return undefined;
}

export function prepareUseMine(
  command: RetainedCommand,
  conflicts: Conflict[],
  ledger: LedgerValue,
  active?: ReadonlySet<string>,
) {
  const lines = conflicts.flatMap(overwriteLines);
  const blocked = conflicts.flatMap((conflict) => unavailable(conflict, ledger, active) ?? []);

  if (blocked.length) {
    return { lines: [...lines, ...blocked] };
  }

  const replay = overwriteCommand(command, conflicts);

  return replay ? { lines, replay } : { lines: [...lines, 'This kind of change can’t be replaced here.'] };
}

type SessionLoader = (intent?: ChangeIntent) => VaultLedgerSession;

async function latestEntries(load: SessionLoader, household: boolean) {
  const session = load();

  if (household) {
    const current = await readHouseholdSession(session);

    return { ledger: current.ledger, revision: current.revision, active: current.active };
  }

  const { replica } = await session.load();
  const snapshot = await replica.readPersonalSnapshot();

  return { ...snapshot, active: undefined };
}

async function checkWaiting(load: SessionLoader, id: string) {
  const { replica } = await load().load();

  await replica.sync(false, true);

  const saved = await replica.changes.get(id);

  if (saved.header.state !== 'to_review') {
    throw new Error('change_unknown');
  }
}

const changedAgain = 'It changed again. Review it again.';

export async function runUseMine(
  id: string,
  { payload, command, household }: { payload: ChangePayload; command: RetainedCommand; household: boolean },
  load: SessionLoader,
  approve: Approve,
  reviewOtherOperations: string[],
) {
  let revision: number | undefined;

  for (;;) {
    await checkWaiting(load, id);

    const current = await latestEntries(load, household);
    const conflicts = overwriteConflicts(payload.guards, current.ledger);
    const review = prepareUseMine(command, conflicts, current.ledger, current.active);

    if (!review.replay || current.revision === revision) {
      return {
        status: 'change_conflict' as const,
        review: revision === undefined ? review.lines : [changedAgain, ...review.lines],
      };
    }

    const guards = payload.guards.map((guard) => ({
      ...guard,
      before: guardedEntry(current.ledger, guard) ?? guard.before,
    }));
    const lines = [
      ...(revision === undefined ? [] : [changedAgain]),
      review.lines.length > 2 ? 'Use my changes' : 'Use my change',
      ...review.lines,
      ...reviewOtherOperations,
    ];
    const digest = await changeApprovalDigest('reapply', id, [canonicalFinanceInput(guards), ...lines]);
    const permit: Approve = async (writeDigest, signal) => {
      const accepted = await approve(digest, signal, undefined, lines);

      signal.throwIfAborted();

      if (!accepted) {
        return undefined;
      }

      if (accepted !== digest) {
        throw new Error('plan_changed');
      }

      const fresh = await latestEntries(load, household);
      const stillAvailable = prepareUseMine(command, conflicts, fresh.ledger, fresh.active).replay;

      if (
        !stillAvailable ||
        !same([...(fresh.active ?? [])].sort(), [...(current.active ?? [])].sort()) ||
        overwriteConflicts(guards, fresh.ledger).length
      ) {
        throw new Error('change_changed_again');
      }

      return writeDigest;
    };
    const session = load({ ...payload, guards, id });

    try {
      const result = await runVaultRuntimeCommand(review.replay, session, household, undefined, permit);

      return result;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !['change_changed_again', 'plan_changed', 'sync_conflict', 'revision-conflict'].includes(error.message)
      ) {
        throw error;
      }

      revision = current.revision;
    }
  }
}
