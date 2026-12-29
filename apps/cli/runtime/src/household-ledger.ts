import { createHash } from 'node:crypto';

import {
  expenseItemHistory,
  expenseItemReview,
  itemHistoryStart,
  canonicalFinanceInput,
  inCurrentOrPreviousMonth,
  localCalendarDate,
  safeTerminalText,
} from '@nive/finance';
import {
  householdCapacityNotices,
  createPurchaseInput,
  planHouseholdLedger,
  dueRecurring,
  householdEntriesForMonth,
  requireWritableHousehold,
  householdMonth,
  householdPurchasePlan,
  householdUsesPurchaseFields,
  type PlannedPurchase,
  householdParticipantsBody,
  householdParticipantsSchema,
  mergeHouseholdParticipants,
  recurringExpenseDate,
  type HouseholdChange,
  type HouseholdContribution,
  type HouseholdExpense,
  type HouseholdEntryLookup,
  type HouseholdLedger,
  type HouseholdRecurringExpense,
} from '@nive/household';
import type { MembershipHead } from '@visomi-stack/shared-db';
import { signSyncRequest } from '@visomi-stack/web-frontend-db';
import { ZodError } from 'zod';

import { InvalidFinanceInput } from './finance-errors';
import { runHouseholdImport } from './household-import';
import {
  householdAssistantUpgrade,
  householdReply,
  type HouseholdOperation,
  type HouseholdQuery,
} from './household-protocol';
import type { RuntimeCustody } from './vault-custody';
import { vaultPath, workspaceTarget, type VaultHttp } from './vault-http';
import type { VaultLedger } from './vault-ledger';
import type { Approve, HouseholdLedgerCommand } from './vault-protocol';

type Entry = HouseholdExpense | HouseholdContribution;
export type HouseholdSnapshot = Awaited<ReturnType<typeof loadHousehold>>;

export async function loadHousehold(
  replica: Pick<VaultLedger, 'readHousehold' | 'writeObject'>,
  head: MembershipHead,
  api: VaultHttp,
  custody: RuntimeCustody,
  signal: AbortSignal,
) {
  const saved = await replica.readHousehold();

  if (!saved) {
    throw new Error('household_ledger_missing');
  }

  const { key, pin } = head;
  const authorization = await signSyncRequest(
    { crypto, binding: { ...custody.binding, key }, custody: custody.device },
    pin.epoch,
    householdParticipantsBody(api.csrf),
    () => signal.throwIfAborted(),
  );
  const response = await api.request(`${vaultPath(key)}/devices/household/participants`, signal, { authorization });
  const participants = householdParticipantsSchema.parse(response);
  const ledger = mergeHouseholdParticipants(saved.value, participants);

  return {
    ...workspaceTarget(key),
    revision: saved.revision,
    generation: key.generation,
    epoch: pin.epoch,
    ledger,
    ...(saved.blocksEnabled && { blocksEnabled: saved.blocksEnabled }),
    active: new Set([ledger.members[0].id, ...participants.map(({ id }) => id)]),
    save: async (updated: HouseholdLedger) => {
      requireWritableHousehold(ledger, saved.blocksEnabled);

      await replica.writeObject(head, updated, saved.revision);
    },
  };
}

export function queryHousehold({ ledger, active }: HouseholdSnapshot, query: HouseholdQuery) {
  const { currency } = ledger;

  if (query.query === 'item-history') {
    const today = localCalendarDate();
    const itemHistory = expenseItemHistory(ledger.expenses, query.name, itemHistoryStart(today, query.months), today);

    return householdReply.parse({ status: 'ok', data: { currency, itemHistory } });
  }

  if (query.query === 'purchase-plan') {
    return householdReply.parse({
      status: 'ok',
      data: { currency, ...householdPurchasePlan(ledger, query.date ?? localCalendarDate()) },
    });
  }

  if (query.query === 'recurring-list') {
    return householdReply.parse({ status: 'ok', data: { currency, recurring: ledger.recurring ?? [] } });
  }

  const month = query.month ?? localCalendarDate(new Date()).slice(0, 7);

  if (query.query === 'recurring-due') {
    const recurring = dueRecurring(ledger, month).map((item) => ({
      ...item,
      date: recurringExpenseDate(month, item.dayOfMonth),
    }));

    return householdReply.parse({ status: 'ok', data: { month, currency, recurring } });
  }

  const totals = householdMonth(ledger, month);

  return householdReply.parse({
    status: 'ok',
    data: {
      month,
      currency,
      totals: { ...totals, members: totals.members.map((member) => ({ ...member, active: active.has(member.id) })) },
      ...householdEntriesForMonth(ledger, month),
      ...householdCapacityNotices(ledger),
    },
  });
}

function requireParticipant(active: ReadonlySet<string>, id: string, previous?: string) {
  if (id !== previous && !active.has(id)) {
    throw new Error('household_participant_unavailable');
  }
}

function requireEntry<T extends Entry>(entry: T | undefined): T {
  if (!entry || entry.voided) {
    throw new Error('household_entry_unavailable');
  }

  return entry;
}

type ResolvedChange = {
  id: string;
  reviewed: boolean;
  change?: HouseholdChange;
  before?: Entry;
  template?: HouseholdRecurringExpense;
  purchase?: PlannedPurchase;
};

function editEntry(
  entries: HouseholdEntryLookup,
  active: ReadonlySet<string>,
  operation: Extract<HouseholdOperation, { kind: 'edit-expense' | 'edit-contribution' }>,
  today: string,
): ResolvedChange {
  switch (operation.kind) {
    case 'edit-expense': {
      const before = requireEntry(entries.expense(operation.id));
      const { voided: _voided, recurringId: _recurringId, items: _items, ...editable } = before;
      const { account, ...changes } = operation.changes;
      const value = { ...editable, ...changes, ...(account !== undefined && { account }) };

      requireParticipant(active, value.payerId, before.payerId);

      return {
        id: before.id,
        before,
        change: { kind: operation.kind, value },
        reviewed:
          (account !== undefined && account !== (before.account ?? null)) ||
          !inCurrentOrPreviousMonth(before.date, today) ||
          !inCurrentOrPreviousMonth(value.date, today),
      };
    }
    case 'edit-contribution': {
      const before = requireEntry(entries.contribution(operation.id));
      const { voided: _voided, ...editable } = before;
      const value = { ...editable, ...operation.changes };

      requireParticipant(active, value.memberId, before.memberId);

      return {
        id: before.id,
        before,
        change: { kind: operation.kind, value },
        reviewed: !inCurrentOrPreviousMonth(before.date, today) || !inCurrentOrPreviousMonth(value.date, today),
      };
    }
  }
}

function resolveChange(
  ledger: HouseholdLedger,
  entries: HouseholdEntryLookup,
  active: ReadonlySet<string>,
  operation: HouseholdOperation,
  today: string,
): ResolvedChange {
  switch (operation.kind) {
    case 'add-expense':
    case 'add-contribution': {
      const previous =
        operation.kind === 'add-expense'
          ? entries.expense(operation.value.id)
          : entries.contribution(operation.value.id);

      if (previous) {
        if (canonicalFinanceInput(previous) !== canonicalFinanceInput(operation.value)) {
          throw new Error('household_entry_conflict');
        }

        return { id: previous.id, reviewed: false };
      }

      const participant = 'payerId' in operation.value ? operation.value.payerId : operation.value.memberId;

      requireParticipant(active, participant);

      return {
        id: operation.value.id,
        change: operation,
        reviewed: operation.kind === 'add-expense' && operation.value.account !== undefined,
      };
    }
    case 'edit-expense':
    case 'edit-contribution':
      return editEntry(entries, active, operation, today);
    case 'void-expense':
    case 'void-contribution': {
      const find = operation.kind === 'void-expense' ? entries.expense : entries.contribution;
      const before = requireEntry(find(operation.id));

      return { id: before.id, before, change: operation, reviewed: true };
    }
    case 'post-recurring':
      return resolveRecurringPost(ledger, entries, operation);
    default:
      return resolvePurchase(ledger, entries, active, operation);
  }
}

function resolvePurchase(
  ledger: HouseholdLedger,
  entries: HouseholdEntryLookup,
  active: ReadonlySet<string>,
  operation: Extract<
    HouseholdOperation,
    { kind: 'create-purchase' | 'edit-purchase' | 'repeat-purchase' | 'record-purchase' | 'delete-purchase' }
  >,
): ResolvedChange {
  const id = operation.kind === 'create-purchase' ? operation.value.id : operation.id;
  const purchase = ledger.plannedPurchases?.find((row) => row.id === id);

  switch (operation.kind) {
    case 'create-purchase': {
      if (purchase) {
        const fields = createPurchaseInput.parse(operation.value);
        const expected = { ...fields, archived: false, items: fields.items.map((item) => ({ ...item, done: false })) };

        if (canonicalFinanceInput(expected) !== canonicalFinanceInput(purchase)) {
          throw new Error('household_entry_conflict');
        }

        return { id, reviewed: false };
      }

      break;
    }
    case 'repeat-purchase': {
      if (ledger.plannedPurchases?.some((row) => row.id === operation.newId)) {
        throw new Error('household_entry_conflict');
      }

      return { id: operation.newId, reviewed: true, change: operation, purchase };
    }
    case 'record-purchase': {
      const { expenseId, payerId } = operation;
      const expense = entries.expense(expenseId);

      if (purchase?.expenseId === expenseId && recordedExpenseMatches(expense, operation)) {
        return { id: expenseId, reviewed: false };
      }

      requireParticipant(active, payerId);

      return { id: expenseId, reviewed: true, change: operation, purchase };
    }
    case 'delete-purchase':
    case 'edit-purchase':
      break;
  }

  return { id, reviewed: true, change: operation, purchase };
}

function recordedExpenseMatches(
  expense: HouseholdExpense | undefined,
  { amountMinor, payerId, date, account }: Pick<HouseholdExpense, 'amountMinor' | 'payerId' | 'date' | 'account'>,
) {
  return (
    expense &&
    !expense.voided &&
    expense.amountMinor === amountMinor &&
    expense.payerId === payerId &&
    expense.date === date &&
    expense.account === account
  );
}

function resolveRecurringPost(
  ledger: HouseholdLedger,
  entries: HouseholdEntryLookup,
  operation: Extract<HouseholdOperation, { kind: 'post-recurring' }>,
): ResolvedChange {
  const previous = entries.expense(operation.expenseId);

  if (previous) {
    throw new Error(
      previous.recurringId === operation.recurringId ? 'household_recurring_posted' : 'household_entry_conflict',
    );
  }

  const template = ledger.recurring?.find(({ id }) => id === operation.recurringId);

  return { id: operation.expenseId, template, change: operation, reviewed: true };
}

function prepare(
  { ledger, active, blocksEnabled }: HouseholdSnapshot,
  operations: HouseholdOperation[],
  today: string,
) {
  requireWritableHousehold(ledger, blocksEnabled);

  let current = ledger;
  let reviewed = operations.length > 1;
  const changes: (Pick<ResolvedChange, 'id' | 'before' | 'template' | 'purchase'> & {
    operation: HouseholdOperation;
    after?: Entry;
    updatedPurchase?: PlannedPurchase;
  })[] = [];
  let changed = false;
  const updated = planHouseholdLedger(ledger, reviewed, (apply, entries) => {
    for (const operation of operations) {
      const {
        change,
        id,
        before,
        template,
        purchase,
        reviewed: needsReview,
      } = resolveChange(current, entries, active, operation, today);

      reviewed ||= needsReview;

      if (!change) {
        changes.push({ operation, id });
        continue;
      }

      current = apply(change);
      const find = change.kind.endsWith('-contribution') ? entries.contribution : entries.expense;
      const isPurchase = change.kind.endsWith('-purchase');
      const after = !isPurchase || change.kind === 'record-purchase' ? find(id) : undefined;
      const purchaseId = change.kind === 'record-purchase' ? change.id : id;
      const updatedPurchase = isPurchase ? current.plannedPurchases?.find((row) => row.id === purchaseId) : undefined;

      const original = canonicalFinanceInput({ before, purchase });
      const result = canonicalFinanceInput({ before: after, purchase: updatedPurchase });

      changed ||= original !== result;
      changes.push({ operation, id, before, template, after, purchase, updatedPurchase });
    }
  });

  const upgrade = !householdUsesPurchaseFields(ledger) && householdUsesPurchaseFields(updated);

  return { updated: changed ? updated : ledger, reviewed: reviewed || upgrade, changes, upgrade };
}

const version = ({ scopeId, tenantId, generation, epoch, revision }: HouseholdSnapshot) => ({
  scopeId,
  tenantId,
  generation,
  epoch,
  revision,
});

export async function runHouseholdLedger(
  value: HouseholdLedgerCommand,
  load: () => Promise<HouseholdSnapshot>,
  signal: AbortSignal,
  approve?: Approve,
) {
  if (value.kind === 'household-read') {
    const current = await load();

    return queryHousehold(current, value.read);
  }

  if (value.kind === 'household-import') {
    return runHouseholdImport(value, load, signal, approve);
  }

  return writeHousehold(load, value.operations, signal, approve, { requireApproval: value.requireApproval });
}

export async function writeHousehold(
  load: () => Promise<HouseholdSnapshot>,
  operations: HouseholdOperation[],
  signal: AbortSignal,
  approve?: Approve,
  { today = localCalendarDate(new Date()), requireApproval = false } = {},
) {
  let current = await load();
  const prepareChanges = (snapshot: HouseholdSnapshot) => {
    try {
      return prepare(snapshot, operations, today);
    } catch (error) {
      if (error instanceof ZodError) {
        throw new InvalidFinanceInput('operations');
      }

      throw error;
    }
  };
  let prepared = prepareChanges(current);
  const digest = (snapshot: HouseholdSnapshot, plan: typeof prepared) =>
    createHash('sha256')
      .update(canonicalFinanceInput({ ...version(snapshot), changes: plan.changes, ledger: plan.updated }))
      .digest('hex');

  const needsApproval = prepared.reviewed || requireApproval;

  if (needsApproval) {
    const { scopeId, revision } = current;
    const expected = digest(current, prepared);
    const details = prepared.changes.flatMap(
      ({ operation, id, before, template, after, purchase, updatedPurchase }) => [
        safeTerminalText(
          canonicalFinanceInput({
            kind: operation.kind,
            id,
            currency: current.ledger.currency,
            before,
            template,
            after,
            purchase,
            updatedPurchase,
          }),
        ),
        ...(after && 'account' in after && after.account
          ? [`Account label visible to Household members: ${safeTerminalText(after.account)}`]
          : []),
        ...(after && 'items' in after ? expenseItemReview(after) : []),
      ],
    );
    const lines = prepared.upgrade ? [householdAssistantUpgrade, ...details] : details;
    const approved = await approve?.(expected, signal, { scopeId, revision, lines });

    signal.throwIfAborted();

    if (!approved) {
      return { status: 'declined' };
    }

    if (approved !== expected) {
      throw new Error('plan_changed');
    }

    const fresh = await load();

    if (canonicalFinanceInput(version(fresh)) !== canonicalFinanceInput(version(current))) {
      throw new Error('plan_changed');
    }

    prepared = prepareChanges(fresh);

    if (digest(fresh, prepared) !== expected) {
      throw new Error('plan_changed');
    }

    current = fresh;
  }

  signal.throwIfAborted();

  if (prepared.updated !== current.ledger) {
    await current.save(prepared.updated).catch((error: unknown) => {
      if (needsApproval && error instanceof Error && error.message === 'sync_conflict') {
        throw new Error('plan_changed', { cause: error });
      }

      throw error;
    });
  }

  return householdReply.parse({
    status: 'applied',
    data: { entryIds: prepared.changes.map(({ id }) => id), ...householdCapacityNotices(prepared.updated) },
  });
}
