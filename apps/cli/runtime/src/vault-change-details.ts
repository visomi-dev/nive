import {
  bootstrapSummary,
  canonicalFinanceInput,
  changePlanSummary,
  formatMoney,
  reviewLine,
  safeTerminalText,
  type Currency,
  type Ledger,
} from '@nive/finance';
import type { PendingWrite } from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

import type { RetainedCommand } from './vault-change-protocol';
import { invoiceLinkDescription } from './invoice-link-protocol';
import type { ChangeGuard, ChangeIntent, VaultChanges } from './vault-changes';

type Entry = ChangeGuard['before'];
const entry = z.looseObject({ id: z.uuid() });
const collections = [
  'accounts',
  'movements',
  'expenses',
  'contributions',
  'transfers',
  'recurring',
  'plannedPurchases',
  'shoppingLists',
  'merchants',
  'goals',
];

function entries(ledger: unknown, collection: string): Entry[] {
  if (!ledger || typeof ledger !== 'object' || !Object.hasOwn(ledger, collection)) {
    return [];
  }

  const rows: unknown = Reflect.get(ledger, collection);

  return Array.isArray(rows) ? rows.filter((row): row is Entry => entry.safeParse(row).success) : [];
}

function changedIds(command: RetainedCommand) {
  if (command.kind === 'merchant-write') {
    const { change } = command;

    if (change.kind === 'link') {
      return change.links.map(({ expenseId }) => expenseId);
    }

    return 'merchantId' in change ? [change.merchantId] : [];
  }

  if (command.kind === 'household-write') {
    return command.operations.flatMap((operation) => ('id' in operation ? [operation.id] : []));
  }

  const operations = financeOperations(command);

  return operations.flatMap((operation) =>
    ['movementId', 'accountId', 'listId'].flatMap((key) => {
      const value: unknown = Reflect.get(operation, key);

      return typeof value === 'string' ? [value] : [];
    }),
  );
}

function financeOperations(command: RetainedCommand) {
  if (command.kind === 'finance-write') {
    return [command.operation];
  }

  return command.kind === 'apply-plan' && 'operations' in command.plan ? command.plan.operations : [];
}

export function captureChangeGuards(command: RetainedCommand, current: unknown, proposed: unknown): ChangeGuard[] {
  const ids = new Set(changedIds(command));

  if (!ids.size) {
    return [];
  }

  return collections.flatMap((collection) => {
    const next = new Map(entries(proposed, collection).map((row) => [row['id'], row]));

    return entries(current, collection).flatMap((before) => {
      const id = String(before['id']);
      const after = next.get(id) ?? null;

      return ids.has(id) && canonicalFinanceInput(before) !== canonicalFinanceInput(after)
        ? [{ collection, id, before, proposed: after }]
        : [];
    });
  });
}

export function changedEntryReview(guards: ChangeGuard[], ledger: unknown) {
  return guards.flatMap(({ collection, id, before, proposed }) => {
    const current = guardedEntry(ledger, { collection, id });

    return canonicalFinanceInput(current ?? null) === canonicalFinanceInput(before)
      ? []
      : [
          'This entry changed since you edited it. Your change is still waiting for review.',
          `Current entry: ${current ? reviewLine(current) : 'Unavailable'}`,
          `Your proposed entry: ${proposed ? reviewLine(proposed) : 'Remove the entry'}`,
        ];
  });
}

export function guardedEntry(ledger: unknown, { collection, id }: Pick<ChangeGuard, 'collection' | 'id'>) {
  return entries(ledger, collection).find((row) => row['id'] === id);
}

function transaction(kind: string, amountMinor: string, currency: Currency, label?: string | null) {
  return `${kind} of ${currency === 'MXN' ? '$' : `${currency} `}${formatMoney(amountMinor, currency)}${label ? ` at ${safeTerminalText(label)}` : ''}`;
}

export function describeChange(
  command: RetainedCommand,
  personalAccounts?: Ledger['accounts'],
  householdCurrency?: Currency,
): string {
  switch (command.kind) {
    case 'link-invoices':
      return invoiceLinkDescription(command);
    case 'finance-write':
      return describePersonalChange(command, personalAccounts);
    case 'apply-plan':
      return describePlan(command.plan, personalAccounts);
    case 'prepare-import':
      return 'Update import history';
    case 'bootstrap':
      return `Set up your finances with ${bootstrapSummary(command.plan)}`;
    case 'household-import':
      return `Import ${command.rows.length} Household entries`;
    case 'household-write': {
      const [operation] = command.operations;

      if (command.operations.length !== 1) {
        return `Make ${command.operations.length} Household changes`;
      }

      if (operation.kind === 'add-expense' && householdCurrency) {
        return transaction('expense', operation.value.amountMinor, householdCurrency, operation.value.description);
      }

      return operation.kind.replaceAll('-', ' ');
    }
    case 'merchant-write':
      return command.change.kind === 'add'
        ? `Add merchant ${safeTerminalText(command.change.value.name)}`
        : `${command.change.kind} merchant`;
  }
}

function describePersonalChange(
  { operation, requestId }: Extract<RetainedCommand, { kind: 'finance-write' }>,
  accounts?: Ledger['accounts'],
) {
  if (operation.kind === 'add_transaction') {
    const { movement } = operation;
    const currency = accounts?.find(({ id }) => id === movement.accountId)?.currency;

    if (currency) {
      return transaction(movement.kind, movement.amountMinor, currency, movement.note);
    }
  } else if (operation.kind === 'rename_account') {
    return `Rename account to ${safeTerminalText(operation.name)}`;
  }

  return changePlanSummary({ requestId, operations: [operation] });
}

function describePlan(plan: Extract<RetainedCommand, { kind: 'apply-plan' }>['plan'], accounts?: Ledger['accounts']) {
  if ('batch' in plan) {
    return `Import ${plan.rows.length} transactions`;
  }

  const { requestId, operations } = plan;

  return operations.length === 1
    ? describePersonalChange({ kind: 'finance-write', requestId, operation: operations[0] }, accounts)
    : changePlanSummary(plan);
}

export function retainBatches(
  changes: VaultChanges,
  intent: ChangeIntent | undefined,
  {
    ledger,
    before,
    generatedIds,
    root,
    accounts,
    currency,
  }: {
    ledger: unknown;
    before: unknown;
    generatedIds: string[];
    root: string;
    accounts?: Ledger['accounts'];
    currency?: Currency;
  },
) {
  let changeId: string | undefined;

  return async (pending: PendingWrite, publishesRoot: boolean) => {
    if (!intent) {
      return;
    }

    if (!changeId) {
      if (intent.guards && changedEntryReview(intent.guards, before).length) {
        throw new Error('plan_changed');
      }

      const { command, id } = intent;

      const savedId = await changes.start(
        {
          command,
          generatedIds,
          guards: captureChangeGuards(command, before, ledger),
          description: describeChange(command, accounts, currency),
        },
        id,
      );

      changeId = savedId;
      intent.id = savedId;
    }

    await changes.link(changeId, pending, publishesRoot ? root : undefined);
  };
}

export function changeIds(reviewed?: string[]) {
  const used: string[] = [];
  const next = () => {
    const id = reviewed ? reviewed[used.length] : crypto.randomUUID();

    if (!id) {
      throw new Error('plan_changed');
    }

    used.push(id);

    return id;
  };

  return { used, next };
}
