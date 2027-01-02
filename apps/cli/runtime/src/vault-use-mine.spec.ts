import { editMovement } from '@nive/finance';
import { changeHouseholdLedger } from '@nive/household';
import { expect, it, vi } from 'vitest';

import { captureChangeGuards } from './vault-change-details';
import { retainedCommand } from './vault-change-protocol';
import { runRetainedChange } from './vault-change-review';
import { openQueuedChange, stageChange } from './vault-queued-change.fixture';

async function setup(fixture: Awaited<ReturnType<typeof openQueuedChange>>) {
  const { a, b, head, entryId, intent, householdScope } = fixture;

  await stageChange(a.newLedger(intent), head, intent.command);

  if (householdScope) {
    const snapshot = await a.ledger.readHousehold();

    if (!snapshot) {
      throw new Error('Missing synthetic Household');
    }

    const base = snapshot.value;
    const edit = (amountMinor: string) =>
      changeHouseholdLedger(base, {
        kind: 'edit-expense',
        value: { ...base.expenses[0], amountMinor },
      });
    const command = retainedCommand.parse({
      kind: 'household-write',
      operations: [{ kind: 'edit-expense', id: entryId, changes: { amountMinor: '26000' } }],
    });
    const change = await a.ledger.changes.start({
      command,
      description: 'Edit expense',
      guards: captureChangeGuards(command, base, edit('26000')),
      generatedIds: [],
    });

    return {
      change,
      publish: async (amount: string) => {
        const current = await b.ledger.readHousehold();

        await b.ledger.writeObject(head, edit(amount), current?.revision);
      },
      amount: async () => {
        const current = await a.ledger.readHousehold();

        return current?.value.expenses[0].amountMinor;
      },
    };
  }

  const { ledger: base } = await a.ledger.readPersonalSnapshot();
  const edit = (amountMinor: string) => editMovement(base, entryId, { amountMinor });
  const command = retainedCommand.parse({
    kind: 'finance-write',
    requestId: crypto.randomUUID(),
    operation: { kind: 'edit_transaction', movementId: entryId, changes: { amountMinor: '26000' } },
  });
  const change = await a.ledger.changes.start({
    command,
    description: 'Edit expense',
    guards: captureChangeGuards(command, base, edit('26000')),
    generatedIds: [],
  });

  return {
    change,
    publish: async (amount: string) => {
      const current = await b.ledger.readPersonalSnapshot();

      await b.ledger.writeObject(head, edit(amount), current.revision);
    },
    amount: async () => {
      const current = await a.ledger.readPersonalSnapshot();

      return current.ledger.movements[0].movement.amountMinor;
    },
  };
}

it.each(['Personal', 'Household'] as const)(
  'requires fresh explicit approval for a conflicting %s expense',
  async (space) => {
    const fixture = await openQueuedChange(space);
    const { a, requests, finish } = fixture;
    const household = space === 'Household';

    try {
      const { change, publish, amount } = await setup(fixture);
      const command = { kind: 'changes-reapply', id: change } as const;
      const override = { ...command, useMine: true } as const;
      const decline = vi.fn(async () => undefined);

      await publish('28000');

      await expect(runRetainedChange(command, a.session, household, decline)).resolves.toMatchObject({
        status: 'change_conflict',
        review: expect.arrayContaining([expect.stringContaining('--use-mine')]),
      });

      expect(decline).not.toHaveBeenCalled();

      await expect(runRetainedChange(override, a.session, household)).rejects.toThrow('change_approval_required');

      await expect(runRetainedChange(override, a.session, household, decline)).resolves.toMatchObject({
        status: 'declined',
      });

      expect(decline).toHaveBeenCalledOnce();
      const current = await amount();

      expect(current).toBe('28000');

      const pushes = requests.length;
      const approve = vi.fn(async (digest: string) => digest);

      approve.mockImplementationOnce(async (digest) => {
        await publish('30000');

        return digest;
      });
      approve.mockImplementationOnce((digest) => {
        expect(requests).toHaveLength(pushes);

        return Promise.resolve(digest);
      });

      await expect(runRetainedChange(override, a.session, household, approve)).resolves.toMatchObject({
        status: 'applied',
      });

      expect(approve).toHaveBeenCalledTimes(2);
      expect(approve.mock.calls[0][0]).not.toBe(approve.mock.calls[1][0]);
      expect(approve).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(AbortSignal),
        undefined,
        expect.arrayContaining([
          'It changed again. Review it again.',
          expect.stringMatching(/Now:.*30000/),
          expect.stringMatching(/Your change:.*26000/),
        ]),
      );
      const final = await amount();

      expect(final).toBe('26000');

      await expect(a.ledger.changes.list()).resolves.toMatchObject({ changes: [] });
    } finally {
      await finish();
    }
  },
  30_000,
);
