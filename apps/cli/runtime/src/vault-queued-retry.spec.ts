import { readFile, rename } from 'node:fs/promises';

import { expect, it, vi } from 'vitest';

import { retainedCommand } from './vault-change-protocol';
import { runVaultRuntimeCommand } from './vault-command';
import { runRetainedChange } from './vault-change-review';
import { openQueuedChange, stageChange } from './vault-queued-change.fixture';
import { writePrivateFile } from './private-path';

type Fixture = Awaited<ReturnType<typeof openQueuedChange>>;

async function expectExpenseCount({ ledger, householdScope, entryId }: Fixture, count: number) {
  if (householdScope) {
    const saved = await ledger.readHousehold();

    expect(saved?.value.expenses.filter(({ id }) => id === entryId)).toHaveLength(count);

    return;
  }

  const saved = await ledger.read();

  expect(saved?.movements.filter(({ id }) => id === entryId)).toHaveLength(count);
}

function anotherExpense({ intent }: Fixture) {
  const { command } = intent;
  const id = crypto.randomUUID();

  if (command.kind === 'finance-write' && command.operation.kind === 'add_transaction') {
    return {
      command: { ...command, requestId: crypto.randomUUID(), operation: { ...command.operation, movementId: id } },
      id,
    };
  }

  if (command.kind === 'household-write' && command.operations[0].kind === 'add-expense') {
    const [operation] = command.operations;

    return { command: { ...command, operations: [{ ...operation, value: { ...operation.value, id } }] }, id };
  }

  throw new Error('Invalid expense fixture');
}

function stagedExpense({ intent, entryId, householdScope }: Fixture) {
  const { command } = intent;
  const dates = Array.from({ length: 80 }, (_, month) =>
    new Date(Date.UTC(2020, month, 15)).toISOString().slice(0, 10),
  );

  if (command.kind === 'finance-write' && command.operation.kind === 'add_transaction') {
    const { operation, requestId } = command;

    return retainedCommand.parse({
      kind: 'apply-plan',
      plan: {
        requestId,
        operations: dates.map((date, index) => ({
          ...operation,
          movementId: index === 0 ? entryId : crypto.randomUUID(),
          movement: { ...operation.movement, date },
        })),
      },
    });
  }

  if (command.kind === 'household-write' && command.operations[0].kind === 'add-expense' && householdScope) {
    const [operation] = command.operations;

    return retainedCommand.parse({
      kind: 'household-import',
      scopeId: householdScope,
      rows: dates.map((date, index) => ({
        ...operation,
        currency: 'MXN',
        value: { ...operation.value, date, id: index === 0 ? entryId : crypto.randomUUID() },
      })),
    });
  }

  throw new Error('Invalid staged expense fixture');
}

describeQueuedRetries('Personal');
describeQueuedRetries('Household');

function describeQueuedRetries(space: 'Personal' | 'Household') {
  it.each(['index-before-delivery', 'index-lost-reply', 'stage-before-delivery', 'stage-lost-reply'] as const)(
    `recovers a %s interruption in ${space}`,
    async (failure) => {
      const fixture = await openQueuedChange(space);
      const { a, head, id, ledger, requests, intent, outage, failNext, finish, householdScope } = fixture;

      try {
        failNext(failure);

        const staged = failure.startsWith('stage-');
        const command = staged ? stagedExpense(fixture) : intent.command;
        const write = staged
          ? runVaultRuntimeCommand(
              command,
              a.session({ command }),
              Boolean(householdScope),
              undefined,
              async (digest) => digest,
            )
          : stageChange(ledger, head, command);

        await expect(write).rejects.toBe(outage);

        const pending = await a.storage.pending(id);
        const listed = await ledger.changes.list();
        const copyId = listed.changes[0].id;
        const attempts = requests.length;

        expect(pending).toEqual(requests.at(-1));
        expect(listed.changes).toMatchObject([{ id: copyId, state: 'unknown' }]);

        await ledger.sync();

        await ledger.sync();

        expect(requests.slice(attempts)).toEqual(failure.endsWith('lost-reply') ? [] : [pending]);

        await expect(a.storage.pending(id)).resolves.toBeUndefined();

        if (staged) {
          await expectExpenseCount(fixture, 0);

          await expect(ledger.changes.list()).resolves.toMatchObject({ changes: [{ id: copyId, state: 'to_review' }] });

          const approve = vi.fn(async (digest: string) => digest);

          await expect(
            runRetainedChange({ kind: 'changes-reapply', id: copyId }, a.session, Boolean(householdScope), approve),
          ).resolves.toMatchObject({ status: householdScope ? 'imported' : 'applied' });

          expect(approve).toHaveBeenCalledOnce();
        }

        await expectExpenseCount(fixture, 1);

        await expect(ledger.changes.list()).resolves.toMatchObject({ changes: [] });

        const next = anotherExpense(fixture);

        await stageChange(a.newLedger(next), head, next.command);

        await expectExpenseCount({ ...fixture, entryId: next.id }, 1);
      } finally {
        await finish();
      }
    },
    30_000,
  );
}

it.each(['Personal', 'Household'] as const)(
  'saves new %s changes after moving an unreadable sidecar aside',
  async (space) => {
    const fixture = await openQueuedChange(space);
    const { ledger, head, intent, path, requests, finish } = fixture;
    const sidecar = [path, 'changes'].join('.');
    const backup = [sidecar, 'quarantine'].join('.');
    const contents = '{"version":1,';

    try {
      await writePrivateFile(sidecar, contents);

      const attempts = requests.length;

      await expect(stageChange(ledger, head, intent.command)).rejects.toThrow('changes_unreadable');

      expect(requests).toHaveLength(attempts);

      await expect(readFile(sidecar, 'utf8')).resolves.toBe(contents);

      await rename(sidecar, backup);

      await stageChange(ledger, head, intent.command);

      await expectExpenseCount(fixture, 1);

      await expect(readFile(backup, 'utf8')).resolves.toBe(contents);
    } finally {
      await finish();
    }
  },
  30_000,
);
