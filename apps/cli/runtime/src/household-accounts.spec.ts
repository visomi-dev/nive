import { localCalendarDate } from '@nive/finance';
import {
  changeHouseholdLedger,
  createHouseholdLedger,
  maxHouseholdAccounts,
  type HouseholdLedger,
} from '@nive/household';
import { expect, it, vi } from 'vitest';

import { householdFailure } from './finance-errors';
import { parseHouseholdArgs } from './household-cli';
import { queryHousehold, writeHousehold } from './household-ledger';
import { householdBatch, type HouseholdOperation } from './household-protocol';
import type { Approve } from './vault-protocol';

const today = '2026-12-21';
const signal = new AbortController().signal;
const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const account = { id: crypto.randomUUID(), name: 'Joint cash', openingMinor: '-250', openingDate: today };
const add = { kind: 'add-account', value: account } as const;
const edit = { kind: 'edit-account', id: account.id, changes: { name: 'Groceries' } } as const;
const archive = { kind: 'archive-account', id: account.id } as const;
const empty = createHouseholdLedger('MXN', owner);
const opened = changeHouseholdLedger(empty, add);

function accountFixture(ledger = empty, accountsEnabled?: boolean) {
  const snapshot = {
    tenantId: crypto.randomUUID(),
    scopeId: crypto.randomUUID(),
    revision: 1,
    generation: 1,
    epoch: 1,
    active: new Set([owner.id]),
    accountsEnabled,
    ledger,
    save: vi.fn(async (updated: HouseholdLedger) => {
      snapshot.ledger = updated;
      snapshot.revision += 1;
    }),
  };
  const load = vi.fn(async () => ({ ...snapshot }));
  const approve = vi.fn<Approve>(async (digest) => digest);

  return { snapshot, load, approve };
}

it('reviews all opening fields, warns only before the first account, and preserves history through edit and archive', async () => {
  const { snapshot, load, approve } = accountFixture(empty, true);
  const first = { id: account.id, name: account.name };

  await expect(
    writeHousehold(load, [{ kind: 'add-account', value: first }], signal, approve, { today }),
  ).resolves.toMatchObject({ status: 'applied', data: { entryIds: [first.id] } });

  const firstReview = approve.mock.calls[0][2];

  expect(firstReview?.lines[0]).toMatch(
    /Everyone should update the Nive app and agent first.*Older versions cannot open this Household/,
  );
  expect(firstReview?.lines[1]).toContain('"currency":"MXN"');
  expect(firstReview?.lines[1]).toContain(
    `"updatedAccount":{"archived":false,"id":"${first.id}","name":"${first.name}","openingDate":"${today}","openingMinor":"0"}`,
  );
  expect(snapshot.ledger.accounts).toEqual([{ ...first, openingDate: today, openingMinor: '0', archived: false }]);

  snapshot.accountsEnabled = false;
  const second = { ...account, id: crypto.randomUUID(), name: 'Joint savings' };
  const contribution = {
    id: crypto.randomUUID(),
    memberId: owner.id,
    date: today,
    amountMinor: '100',
    accountId: first.id,
  };

  await writeHousehold(load, [{ kind: 'add-account', value: second }], signal, approve, { today });

  await writeHousehold(load, [{ kind: 'add-contribution', value: contribution }], signal, approve, { today });

  await writeHousehold(load, [edit], signal, approve, { today });

  await writeHousehold(load, [archive], signal, approve, { today });

  expect(approve.mock.calls.slice(1).flatMap((call) => call[2]?.lines)).not.toContain(firstReview?.lines[0]);
  expect(snapshot.ledger.contributions).toEqual([contribution]);
  expect(queryHousehold(snapshot, { query: 'accounts' })).toMatchObject({
    data: {
      accounts: [
        {
          ...first,
          name: edit.changes.name,
          openingDate: today,
          openingMinor: '0',
          archived: true,
          balanceMinor: '100',
        },
        { ...second, archived: false, balanceMinor: '-250' },
      ],
    },
  });
});

it.each([
  { operation: add, ledger: empty },
  { operation: edit, ledger: opened },
  { operation: archive, ledger: opened },
])(
  'requires approval for $operation.kind and writes nothing on decline or a mismatched digest',
  async ({ operation, ledger }) => {
    const { snapshot, load } = accountFixture(ledger, true);
    const decline = vi.fn<Approve>(async () => undefined);

    await expect(writeHousehold(load, [operation], signal, undefined, { today })).resolves.toEqual({
      status: 'declined',
    });

    await expect(writeHousehold(load, [operation], signal, decline, { today })).resolves.toEqual({
      status: 'declined',
    });

    await expect(writeHousehold(load, [operation], signal, async () => 'a'.repeat(64), { today })).rejects.toThrow(
      'plan_changed',
    );

    expect(decline).toHaveBeenCalledOnce();
    expect(snapshot.save).not.toHaveBeenCalled();
    expect(snapshot.ledger).toBe(ledger);
  },
);

it('retries the same add, rename and archive without adding a revision, and rejects changed values for an existing ID', async () => {
  const { snapshot, load, approve } = accountFixture(empty, true);
  const defaultDateAdd = {
    kind: 'add-account',
    value: { id: account.id, name: account.name, openingMinor: '-250' },
  } as const;

  await writeHousehold(load, [defaultDateAdd], signal, approve, { today });

  await expect(writeHousehold(load, [defaultDateAdd], signal, approve, { today: '2026-12-22' })).resolves.toMatchObject(
    {
      status: 'applied',
      data: { entryIds: [account.id] },
    },
  );

  for (const values of [{ name: 'Another name' }, { openingMinor: '1' }, { openingDate: '2026-12-22' }]) {
    await expect(
      writeHousehold(load, [{ ...add, value: { ...account, ...values } }], signal, approve, { today }),
    ).rejects.toThrow('household_account_id_conflict');
  }

  for (const operation of [edit, archive]) {
    await writeHousehold(load, [operation], signal, approve, { today });

    await expect(writeHousehold(load, [operation], signal, approve, { today })).resolves.toMatchObject({
      status: 'applied',
    });
  }

  expect(approve).toHaveBeenCalledTimes(6);
  expect(approve.mock.calls[1][2]?.lines[0]).toContain(`"openingDate":"${today}"`);
  expect(snapshot.save).toHaveBeenCalledTimes(3);
  expect(snapshot.ledger.accounts).toEqual([{ ...account, name: edit.changes.name, archived: true }]);
});

const full = {
  ...opened,
  accounts: Array.from({ length: maxHouseholdAccounts }, (_, index) => ({
    ...account,
    id: crypto.randomUUID(),
    name: `Account ${index}`,
    archived: false,
  })),
};
const scheduled = changeHouseholdLedger(opened, {
  kind: 'add-recurring',
  value: {
    id: crypto.randomUUID(),
    payerId: owner.id,
    accountId: account.id,
    description: 'Synthetic rent',
    amountMinor: '100',
    dayOfMonth: 25,
  },
});
const differentId = crypto.randomUUID();

it.each<{ operation: HouseholdOperation; ledger: HouseholdLedger; error: string }>([
  {
    operation: { ...add, value: { ...account, id: differentId, name: 'JOINT CASH' } },
    ledger: opened,
    error: 'household_account_duplicate',
  },
  { operation: add, ledger: full, error: 'household_account_limit' },
  { operation: { ...edit, id: differentId }, ledger: opened, error: 'household_account_unavailable' },
  { operation: { ...archive, id: differentId }, ledger: opened, error: 'household_account_unavailable' },
  { operation: archive, ledger: scheduled, error: 'household_account_recurring' },
])('rejects $error before review', async ({ operation, ledger, error }) => {
  const { snapshot, load, approve } = accountFixture(ledger);

  await expect(writeHousehold(load, [operation], signal, approve, { today })).rejects.toThrow(error);

  expect(householdFailure(new Error(error))).toMatchObject({ error });
  expect(approve).not.toHaveBeenCalled();
  expect(snapshot.save).not.toHaveBeenCalled();
});

it.each([false, undefined])('rejects first-account creation when enablement is %s', async (enabled) => {
  const { snapshot, load, approve } = accountFixture(empty, enabled);

  await expect(writeHousehold(load, [add], signal, approve, { today })).rejects.toThrow('household_accounts_disabled');

  expect(householdFailure(new Error('household_accounts_disabled'))).toMatchObject({
    error: 'household_accounts_disabled',
    message: expect.stringContaining('first Household account'),
  });
  expect(approve).not.toHaveBeenCalled();
  expect(snapshot.save).not.toHaveBeenCalled();
});

it('rechecks first-account enablement after approval and keeps the ledger byte for byte if the switch turns off', async () => {
  const { snapshot, load } = accountFixture(empty, true);
  const before = JSON.stringify(snapshot.ledger);
  const approve = vi.fn<Approve>(async (digest) => {
    snapshot.accountsEnabled = false;

    return digest;
  });

  await expect(writeHousehold(load, [add], signal, approve, { today })).rejects.toThrow('household_accounts_disabled');

  expect(approve).toHaveBeenCalledOnce();
  expect(load).toHaveBeenCalledTimes(2);
  expect(snapshot.save).not.toHaveBeenCalled();
  expect(JSON.stringify(snapshot.ledger)).toBe(before);
});

it('uses a newly created account later in a batch and publishes one revision only after the entire batch validates', async () => {
  const { snapshot, load, approve } = accountFixture(empty, true);
  const expense = {
    id: crypto.randomUUID(),
    payerId: owner.id,
    date: today,
    amountMinor: '50',
    description: 'Synthetic expense',
    accountId: account.id,
  };
  const record = { kind: 'add-expense', value: expense };

  await expect(writeHousehold(load, householdBatch.parse([record, add]), signal, approve, { today })).rejects.toThrow(
    'household_account_unavailable',
  );

  expect(snapshot.save).not.toHaveBeenCalled();
  expect(approve).not.toHaveBeenCalled();

  await expect(
    writeHousehold(load, householdBatch.parse([add, record]), signal, approve, { today }),
  ).resolves.toMatchObject({ status: 'applied', data: { entryIds: [account.id, expense.id] } });

  expect(approve.mock.calls[0][2]?.lines).toContain(`Household account: ${account.name}`);
  expect(snapshot.ledger.expenses).toEqual([expense]);
  expect(snapshot.ledger.accounts).toEqual([{ ...account, archived: false }]);
  expect(snapshot.revision).toBe(2);
  expect(snapshot.save).toHaveBeenCalledOnce();
});

it('reviews the old and new opening values and balance, and rejects dates after linked entries', async () => {
  const contribution = {
    id: crypto.randomUUID(),
    memberId: owner.id,
    date: today,
    amountMinor: '100',
    accountId: account.id,
  };
  const other = { ...account, id: crypto.randomUUID(), name: 'Joint savings' };
  const accounts = changeHouseholdLedger(opened, { kind: 'add-account', value: other });
  const ledger = changeHouseholdLedger(accounts, { kind: 'add-contribution', value: contribution });
  const { snapshot, load, approve } = accountFixture(ledger);
  const invalid = { ...edit, changes: { openingDate: '2026-12-22' } };

  await expect(writeHousehold(load, [invalid], signal, approve, { today })).rejects.toThrow(
    'household_account_before_opening',
  );

  await expect(
    writeHousehold(load, [{ ...edit, changes: { name: 'JOINT SAVINGS' } }], signal, approve, { today }),
  ).rejects.toThrow('household_account_duplicate');

  expect(approve).not.toHaveBeenCalled();
  expect(snapshot.save).not.toHaveBeenCalled();

  const changes = { name: 'Groceries', openingMinor: '500', openingDate: '2026-12-20' };

  await writeHousehold(load, [{ ...edit, changes }], signal, approve, { today });

  const line = approve.mock.calls[0][2]?.lines[0] ?? '';

  expect(JSON.parse(line)).toMatchObject({
    account: { ...account, archived: false },
    updatedAccount: { ...account, ...changes, archived: false },
    balance: { beforeMinor: '-150', afterMinor: '600', changeMinor: '750' },
  });
  expect(snapshot.ledger.contributions).toEqual([contribution]);
});

it('reads shared accounts and reviews both sides of transfers before saving', async () => {
  const first = { id: crypto.randomUUID(), name: 'Joint cash', openingMinor: '500', openingDate: '2026-12-01' };
  const second = { id: crypto.randomUUID(), name: 'Joint savings', openingMinor: '-10', openingDate: '2026-12-01' };
  const expense = {
    id: crypto.randomUUID(),
    date: today,
    payerId: owner.id,
    amountMinor: '90',
    description: 'Synthetic expense',
  };
  const personalPaid = changeHouseholdLedger(createHouseholdLedger('MXN', owner), {
    kind: 'add-expense',
    value: expense,
  });
  const snapshot = {
    tenantId: crypto.randomUUID(),
    scopeId: crypto.randomUUID(),
    revision: 1,
    generation: 1,
    epoch: 1,
    active: new Set([owner.id]),
    save: vi.fn<(ledger: HouseholdLedger) => Promise<void>>().mockResolvedValue(undefined),
  };
  let ledger = changeHouseholdLedger(personalPaid, { kind: 'add-account', value: first });

  ledger = changeHouseholdLedger(ledger, { kind: 'add-account', value: second });
  const load = async () => ({ ...snapshot, ledger });
  const approval = vi.fn(async (digest: string) => digest);
  const transfer = {
    id: crypto.randomUUID(),
    fromAccountId: first.id,
    toAccountId: second.id,
    date: today,
    amountMinor: '90',
  };
  const operation = { kind: 'add-transfer', value: transfer } as const;

  await expect(writeHousehold(load, [operation], signal)).resolves.toEqual({ status: 'declined' });

  expect(snapshot.save).not.toHaveBeenCalled();

  await expect(writeHousehold(load, [operation], signal, approval)).resolves.toMatchObject({ status: 'applied' });

  expect(approval).toHaveBeenCalledWith(
    expect.any(String),
    signal,
    expect.objectContaining({
      lines: expect.arrayContaining(['Household account: Joint cash → Joint savings']),
    }),
  );

  ledger = snapshot.save.mock.calls[0][0];

  const paid = await load();

  expect(queryHousehold(paid, { query: 'accounts' })).toMatchObject({
    data: {
      accounts: [
        { id: first.id, balanceMinor: '410' },
        { id: second.id, balanceMinor: '80' },
      ],
    },
  });

  expect(queryHousehold(paid, { query: 'month', month: today.slice(0, 7) })).toMatchObject({
    data: { transfers: [transfer], totals: { spentMinor: expense.amountMinor } },
  });

  await writeHousehold(load, [operation], signal);

  expect(snapshot.save).toHaveBeenCalledTimes(1);

  await writeHousehold(
    load,
    [{ kind: 'edit-transfer', id: transfer.id, changes: { amountMinor: '100' } }],
    signal,
    approval,
  );

  ledger = snapshot.save.mock.calls[1][0];

  await writeHousehold(load, [{ kind: 'void-transfer', id: transfer.id }], signal, approval);

  ledger = snapshot.save.mock.calls[2][0];

  const restored = await load();

  expect(queryHousehold(restored, { query: 'accounts' })).toMatchObject({
    data: {
      accounts: [
        { id: first.id, balanceMinor: '500' },
        { id: second.id, balanceMinor: '-10' },
      ],
    },
  });

  await writeHousehold(
    load,
    [
      {
        kind: 'edit-expense',
        id: expense.id,
        changes: { accountId: first.id },
      },
    ],
    signal,
    approval,
  );

  expect(approval).toHaveBeenLastCalledWith(
    expect.any(String),
    signal,
    expect.objectContaining({
      lines: expect.arrayContaining(['Household account: Joint cash']),
    }),
  );

  expect(snapshot.save.mock.calls[3][0].expenses[0].accountId).toBe(first.id);
});

it('parses the account read and accepts explicit account IDs for transfer operations', async () => {
  const from = crypto.randomUUID();
  const to = crypto.randomUUID();

  await expect(parseHouseholdArgs(['accounts', '--json'])).resolves.toMatchObject({
    json: true,
    command: { command: { kind: 'household-read', read: { query: 'accounts' } } },
  });

  await expect(
    parseHouseholdArgs(['transfer', 'add', '--from', from, '--to', to, '--amount-minor', '80', '--date', today]),
  ).resolves.toMatchObject({
    command: {
      command: {
        kind: 'household-write',
        operations: [
          {
            kind: 'add-transfer',
            value: { fromAccountId: from, toAccountId: to, amountMinor: '80', date: today },
          },
        ],
      },
    },
  });
});

it('parses account writes, requires a stable add UUID and accepts partial account edits', async () => {
  const id = account.id;
  const addArgs = ['accounts', 'add', '--id', id, '--name', account.name];
  const {
    command: { command },
  } = await parseHouseholdArgs(addArgs);

  expect(command).toMatchObject({
    kind: 'household-write',
    operations: [{ kind: 'add-account', value: { id, name: account.name, openingMinor: '0' } }],
  });

  if (command.kind !== 'household-write') {
    throw new Error('Expected an account write');
  }

  const { snapshot, load, approve } = accountFixture(empty, true);

  await writeHousehold(load, command.operations, signal, approve);

  expect(snapshot.ledger.accounts?.[0].openingDate).toBe(localCalendarDate());

  await expect(
    parseHouseholdArgs([...addArgs, '--opening-minor=-250', '--opening-date', today]),
  ).resolves.toMatchObject({ command: { command: { operations: [add] } } });

  await expect(
    parseHouseholdArgs(['accounts', 'edit', '--id', id, '--name', edit.changes.name]),
  ).resolves.toMatchObject({
    command: { command: { operations: [edit] } },
  });

  await expect(parseHouseholdArgs(['accounts', 'archive', '--id', id])).resolves.toMatchObject({
    command: { command: { operations: [archive] } },
  });

  await expect(parseHouseholdArgs(['accounts', 'add', '--name', account.name])).rejects.toMatchObject({
    field: 'operations.0.value.id',
  });

  await expect(parseHouseholdArgs([...addArgs, '--opening-minor=1.50'])).rejects.toMatchObject({
    field: 'operations.0.value.openingMinor',
  });

  await expect(
    parseHouseholdArgs(['accounts', 'edit', '--id', id, '--opening-minor=-12', '--opening-date', today]),
  ).resolves.toMatchObject({
    command: {
      command: { operations: [{ kind: 'edit-account', id, changes: { openingMinor: '-12', openingDate: today } }] },
    },
  });

  await expect(parseHouseholdArgs(['accounts', 'edit', '--id', id])).rejects.toMatchObject({
    field: 'operations.0.changes',
  });
});
