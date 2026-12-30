import { changeHouseholdLedger, createHouseholdLedger, type HouseholdLedger } from '@nive/household';
import { expect, it, vi } from 'vitest';

import { parseHouseholdArgs } from './household-cli';
import { writeHousehold } from './household-ledger';
import { householdBatch, householdOperations } from './household-protocol';
import type { Approve } from './vault-protocol';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const participant = { id: crypto.randomUUID(), name: 'Synthetic participant' };
const date = '2026-12-01';
const month = date.slice(0, 7);
const account = { id: crypto.randomUUID(), name: 'Household cash', openingDate: date, openingMinor: '3000' };
const value = {
  id: crypto.randomUUID(),
  payerId: owner.id,
  description: 'Synthetic rent',
  amountMinor: '900',
  dayOfMonth: 8,
};
const fresh = { ...createHouseholdLedger('MXN', owner), members: [owner, participant] };
const signal = new AbortController().signal;
const active = changeHouseholdLedger(fresh, { kind: 'add-recurring', value });
const paused = changeHouseholdLedger(active, { kind: 'pause-recurring', id: value.id });
const add = { kind: 'add-recurring', value } as const;
const changes = { description: 'Synthetic rent update', amountMinor: '1000', dayOfMonth: 9, payerId: participant.id };
const edit = { kind: 'edit-recurring', id: value.id, changes } as const;
const pause = { kind: 'pause-recurring', id: value.id } as const;
const resume = { kind: 'resume-recurring', id: value.id } as const;
const post = { kind: 'post-recurring', recurringId: value.id, month, expenseId: crypto.randomUUID() } as const;

function fixture(ledger: HouseholdLedger) {
  const snapshot = {
    scopeId: crypto.randomUUID(),
    tenantId: crypto.randomUUID(),
    revision: 1,
    generation: 1,
    epoch: 1,
    ledger,
    accountsEnabled: true,
    active: new Set([owner.id, participant.id]),
    save: vi.fn(async (updated: HouseholdLedger) => {
      snapshot.ledger = updated;
      snapshot.revision += 1;
    }),
  };

  return { snapshot, load: async () => ({ ...snapshot }), approve: vi.fn<Approve>(async (digest) => digest) };
}

it.each([
  {
    action: 'add',
    fields: ['--description', value.description, '--payer', owner.id, '--amount-minor', '900', '--day-of-month', '8'],
    operation: add,
    ledger: fresh,
    expected: { ...value, active: true },
  },
  {
    action: 'edit',
    fields: [
      '--description',
      changes.description,
      '--payer',
      participant.id,
      '--amount-minor',
      '1000',
      '--day-of-month',
      '9',
    ],
    operation: edit,
    ledger: active,
    expected: { ...value, ...changes, active: true },
  },
  { action: 'pause', fields: [], operation: pause, ledger: active, expected: { ...value, active: false } },
  { action: 'resume', fields: [], operation: resume, ledger: paused, expected: { ...value, active: true } },
])(
  'parses, reviews, applies and retries recurring $action',
  async ({ action, fields, operation, ledger, expected }) => {
    const { snapshot, load, approve } = fixture(ledger);
    const decline = vi.fn<Approve>(async () => undefined);

    await expect(parseHouseholdArgs(['recurring', action, '--id', value.id, ...fields])).resolves.toMatchObject({
      command: { command: { operations: [operation] } },
    });

    await expect(writeHousehold(load, [operation], signal)).resolves.toEqual({ status: 'declined' });

    await expect(writeHousehold(load, [operation], signal, decline)).resolves.toEqual({ status: 'declined' });

    await expect(
      writeHousehold(load, [operation], signal, async (digest) => {
        snapshot.revision += 1;

        return digest;
      }),
    ).rejects.toThrow('plan_changed');

    expect(decline).toHaveBeenCalledOnce();
    expect(snapshot.save).not.toHaveBeenCalled();

    await expect(writeHousehold(load, [operation], signal, approve)).resolves.toMatchObject({ status: 'applied' });

    await expect(writeHousehold(load, [operation], signal, approve)).resolves.toMatchObject({ status: 'applied' });

    expect(approve).toHaveBeenCalledTimes(2);
    expect(snapshot.ledger.recurring).toEqual([expected]);
    expect(snapshot.save).toHaveBeenCalledOnce();
  },
);

it.each([edit, pause, resume])('rejects an unknown recurring ID for $kind', async (operation) => {
  const { snapshot, load, approve } = fixture(active);

  await expect(writeHousehold(load, [{ ...operation, id: crypto.randomUUID() }], signal, approve)).rejects.toThrow(
    'household_entry_unavailable',
  );

  expect(approve).not.toHaveBeenCalled();
  expect(snapshot.save).not.toHaveBeenCalled();
});

it('rejects conflicts for an existing template UUID and does not resume an exact create retry', async () => {
  const { snapshot, load, approve } = fixture(paused);

  await expect(
    writeHousehold(load, [{ ...add, value: { ...value, amountMinor: '1' } }], signal, approve),
  ).rejects.toThrow('household_recurring_id_conflict');

  await expect(writeHousehold(load, [add], signal, approve)).resolves.toMatchObject({ status: 'applied' });

  expect(snapshot.ledger.recurring?.[0].active).toBe(false);
  expect(snapshot.save).not.toHaveBeenCalled();
});

it('follows the domain rules for account choice, paused posting and archived account references', async () => {
  const withAccount = changeHouseholdLedger(paused, { kind: 'add-account', value: account });
  const linked = changeHouseholdLedger(withAccount, {
    kind: 'edit-recurring',
    value: { ...value, accountId: account.id },
  });
  const archived = changeHouseholdLedger(linked, { kind: 'archive-account', id: account.id });
  const { snapshot, load, approve } = fixture(archived);
  const unavailable = {
    kind: 'add-recurring',
    value: { ...value, id: crypto.randomUUID(), accountId: account.id },
  } as const;

  await expect(writeHousehold(load, [unavailable], signal, approve)).rejects.toThrow('household_account_unavailable');

  await expect(writeHousehold(load, [resume], signal, approve)).rejects.toThrow('household_account_recurring');

  await expect(writeHousehold(load, [post], signal, approve)).rejects.toThrow('household_entry_unavailable');

  await expect(
    writeHousehold(load, [{ ...edit, changes: { payerId: crypto.randomUUID() } }], signal, approve),
  ).rejects.toThrow('household_participant_unavailable');

  expect(snapshot.save).not.toHaveBeenCalled();

  const clear = { ...edit, changes: { accountId: null } };

  await expect(parseHouseholdArgs(['recurring', 'edit', '--id', value.id, '--account-id='])).resolves.toMatchObject({
    command: { command: { operations: [clear] } },
  });

  await writeHousehold(load, [clear, resume], signal, approve);

  expect(snapshot.ledger.recurring?.[0]).toMatchObject({ ...value, active: true });
  expect(snapshot.ledger.recurring?.[0].accountId).toBeUndefined();
});

it.each([
  { kind: 'add-recurring', input: { ...add, value: { ...value, dayOfMonth: 29 } } },
  { kind: 'add-recurring', input: { ...add, value: { ...value, amountMinor: '-5' } } },
  { kind: 'add-recurring', input: { ...add, value: { ...value, id: undefined } } },
  { kind: 'edit-recurring', input: { ...edit, changes: {} } },
  { kind: 'edit-recurring', input: { ...edit, changes: { description: '' } } },
  { kind: 'pause-recurring', input: { ...pause, id: 'invalid' } },
  { kind: 'resume-recurring', input: { ...resume, id: 'invalid' } },
] as const)('rejects invalid $kind inputs', ({ kind, input }) => {
  expect(householdOperations[kind].safeParse(input).success).toBe(false);
});

it('applies account and template changes in order, then posts from the edited template in one revision', async () => {
  const { snapshot, load, approve } = fixture(fresh);
  const open = { kind: 'add-account', value: account };
  const schedule = { ...add, value: { ...value, accountId: account.id } };

  await expect(writeHousehold(load, householdBatch.parse([schedule, open]), signal, approve)).rejects.toThrow(
    'household_account_unavailable',
  );

  expect(snapshot.save).not.toHaveBeenCalled();

  const operations = householdBatch.parse([open, schedule, edit, pause, resume, post]);

  await writeHousehold(load, operations, signal, approve);

  expect(approve).toHaveBeenCalledOnce();
  expect(snapshot.revision).toBe(2);
  expect(snapshot.save).toHaveBeenCalledOnce();
  expect(snapshot.ledger.expenses).toEqual([
    {
      id: post.expenseId,
      date: '2026-12-09',
      accountId: account.id,
      recurringId: value.id,
      payerId: participant.id,
      amountMinor: '1000',
      description: changes.description,
    },
  ]);
  expect(approve.mock.calls[0][2]?.lines.some((line) => line.includes('"updatedTemplate"'))).toBe(true);
});
