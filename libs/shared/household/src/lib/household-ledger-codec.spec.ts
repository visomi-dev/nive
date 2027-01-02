import { createHash } from 'node:crypto';

import { padLedgerBlock } from '@nive/finance';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { householdLedgerObjectId } from './household-access';
import { householdBlockEntryLimit, householdEntryLimit } from './household-capacity';
import { diffHouseholdLedger } from './household-ledger-writes';
import {
  householdIndexText,
  householdLedgerText,
  joinHouseholdLedger,
  readHouseholdLedger,
  requireLegacyHouseholdText,
  requireLegacyHouseholdWriteText,
  splitHouseholdLedger,
} from './household-ledger-codec';
import {
  changeHouseholdLedger,
  createHouseholdLedger,
  householdContributionSchema,
  householdExpenseFields,
  householdLedgerFields,
  householdRecurringExpenseSchema,
  type HouseholdLedger,
} from './household-ledger';

const id = () => crypto.randomUUID();
const fixtureId = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const owner = { id: id(), name: 'é'.repeat(80) };
const maxAccount = '界'.repeat(48);
const maxDescription = '\u0000'.repeat(140);

it('writes the same flat and indexed Household bytes as 0.8.0 for an ordinary edit', () => {
  const member = { id: fixtureId(0), name: 'Synthetic member' };
  const expense = {
    id: fixtureId(1),
    payerId: member.id,
    amountMinor: '100',
    date: '2026-01-01',
    description: 'Synthetic expense',
  };
  const before = changeHouseholdLedger(createHouseholdLedger('MXN', member), {
    kind: 'add-expense',
    value: expense,
  });
  const after = changeHouseholdLedger(before, {
    kind: 'edit-expense',
    value: { ...expense, amountMinor: '125', description: 'Synthetic correction' },
  });
  const previous = splitHouseholdLedger(before, () => fixtureId(10));
  const plan = diffHouseholdLedger(previous, after, 1, () => fixtureId(11));

  expect(createHash('sha256').update(householdLedgerText(after)).digest('hex')).toBe(
    '80921871c9c747ba5e7f7774e4ef34cea3a0f6e0dd0ccab76cee7e90b3f44f38',
  );
  expect(createHash('sha256').update(JSON.stringify(plan)).digest('hex')).toBe(
    'cf7e591b32fca8278f5222814aff739ed46e8353a07332751d48ee9d4061796c',
  );
});

const recurring = {
  id: id(),
  description: maxDescription,
  payerId: owner.id,
  amountMinor: '9'.repeat(18),
  dayOfMonth: 28,
  active: true,
};
const fixtureMonth = (index: number) => ['2026-12', '2026-01', '2025-09'][index % 3];
const base = createHouseholdLedger('MXN', owner);

it('creates a monolithic v2 Household and publishes a v3 index when using blocks', async () => {
  expect(base.version).toBe(2);

  await expect(readHouseholdLedger(JSON.stringify(base), async () => undefined)).resolves.toEqual(base);

  const { publish } = diffHouseholdLedger(undefined, base, 0, id);

  expect(publish).toHaveLength(1);
  expect(JSON.parse(publish[0].text)).toMatchObject({ version: 3, blocks: [] });
});

function ledger(count: number, version: HouseholdLedger['version'] = 3, account?: string): HouseholdLedger {
  const countExpenses = Math.ceil(count / 2);
  const entry = (index: number) => ({
    id: id(),
    date: `${fixtureMonth(index)}-28`,
    amountMinor: recurring.amountMinor,
    voided: index % 2 === 0,
  });

  return {
    ...base,
    version,
    expenses: Array.from({ length: countExpenses }, (_, index) => ({
      ...entry(index),
      payerId: owner.id,
      description: maxDescription,
      recurringId: recurring.id,
      ...(account && { account }),
    })),
    contributions: Array.from({ length: count - countExpenses }, (_, index) => ({
      ...entry(index),
      memberId: owner.id,
      note: maxDescription,
    })),
    recurring: [recurring],
  };
}

it('reads monolithic v2 without changing the records or loading blocks and rejects v1', async () => {
  const entries = ledger(8, 2);
  const input = JSON.stringify({
    ...entries,
    inviteLabels: { [id()]: { name: 'Synthetic invitation' } },
  });
  const output = await readHouseholdLedger(input, () => Promise.reject(new Error('unexpected block')));

  expect(JSON.stringify(output)).toBe(input);

  await expect(
    readHouseholdLedger(JSON.stringify({ ...entries, version: 1 }), async () => undefined),
  ).rejects.toThrow();

  await expect(readHouseholdLedger(JSON.stringify(ledger(801, 2)), async () => undefined)).rejects.toThrow();
});

it('restores the order, flags and recurring links at the block-format limit', async () => {
  const original = ledger(householdBlockEntryLimit, 3, maxAccount);
  const { index, units } = splitHouseholdLedger(original, id);
  const byId = new Map(units.map((unit) => [unit.objectId, unit]));

  expect(index.blocks.length).toBeGreaterThan(3);

  expect(joinHouseholdLedger(index, [...units].reverse())).toEqual(original);

  await expect(readHouseholdLedger(JSON.stringify(index), async (objectId) => byId.get(objectId))).resolves.toEqual(
    original,
  );

  expect(() => splitHouseholdLedger(ledger(householdBlockEntryLimit + 1), id)).toThrow();

  await expect(
    readHouseholdLedger(
      JSON.stringify({
        ...index,
        blocks: [...index.blocks, { objectId: id(), month: '2024-01', part: 1, count: 1, revision: 1 }],
      }),
      async () => undefined,
    ),
  ).rejects.toThrow();
});

it('opens a v3 layout with 5,000 entries and grows it in place', async () => {
  const { index, units } = splitHouseholdLedger(ledger(5000), id);
  const byId = new Map(units.map((unit) => [unit.objectId, unit]));
  const original = await readHouseholdLedger(JSON.stringify(index), async (objectId) => byId.get(objectId));
  const { voided: _voided, recurringId: _recurringId, ...value } = original.expenses[0];
  const next = changeHouseholdLedger(original, { kind: 'add-expense', value: { ...value, id: id() } });
  const updated = splitHouseholdLedger(next, id, { index, units });

  expect(updated.index.version).toBe(3);
  expect(updated.index.blocks.reduce((sum, block) => sum + block.count, 0)).toBe(5001);
  expect(joinHouseholdLedger(updated.index, updated.units)).toEqual(next);
});

it('refuses missing, duplicate, foreign and wrong-revision blocks', () => {
  const { index, units } = splitHouseholdLedger(ledger(12), id);
  const [first, second, ...rest] = units;

  for (const invalid of [
    [second, ...rest],
    [second, second, ...rest],
    [{ ...first, objectId: id() }, second, ...rest],
    [{ ...first, revision: 2 }, second, ...rest],
  ]) {
    expect(() => joinHouseholdLedger(index, invalid)).toThrow();
  }

  const [reference, ...remaining] = index.blocks;

  for (const invalid of [
    { ...reference, month: '2024-01' },
    { ...reference, count: reference.count + 1 },
    { ...reference, part: 2 },
    { ...reference, objectId: index.blocks[1].objectId },
  ]) {
    expect(() => joinHouseholdLedger({ ...index, blocks: [invalid, ...remaining] }, units)).toThrow();
  }
});

it('refuses invalid positions, dates, duplicate IDs across blocks and unknown references', () => {
  const { index, units } = splitHouseholdLedger(ledger(12), id);
  const [first, second, ...rest] = units;
  const expected = JSON.parse(first.text);
  const otherId = JSON.parse(second.text).expenses[0][1].id;

  const [position, entry] = expected.expenses[0];
  const cases = [
    [11, entry],
    [position, { ...entry, date: '2024-01-01' }],
    [position, { ...entry, id: otherId }],
    [position, { ...entry, payerId: id() }],
    [position, { ...entry, recurringId: id() }],
  ];

  for (const change of cases) {
    const text = padLedgerBlock(JSON.stringify({ ...expected, expenses: [change, ...expected.expenses.slice(1)] }));

    expect(() => joinHouseholdLedger(index, [{ ...first, text }, second, ...rest])).toThrow();
  }
});

it('only rewrites the affected month blocks and preserves entry order when a month disappears', () => {
  const source = ledger(3);
  const [moved] = source.expenses;
  const targetDate = source.expenses[1].date;
  const after: HouseholdLedger = {
    ...source,
    expenses: [{ ...moved, date: targetDate, recurringId: undefined }, source.expenses[1]],
  };

  // Give the contribution a month untouched by the expense move.
  source.contributions[0].date = '2026-08-01';
  const previous = splitHouseholdLedger(source, id);
  const { stage, publish, index } = diffHouseholdLedger(previous, after, 1, id);
  const movedFrom = previous.index.blocks.find(({ month }) => month === moved.date.slice(0, 7))!;
  const movedTo = previous.index.blocks.find(({ month }) => month === targetDate.slice(0, 7))!;
  const untouched = previous.index.blocks.find(({ month }) => month === '2026-08')!;

  expect(stage).toEqual([]);
  expect(publish.map(({ objectId, expectedRevision, kind }) => ({ objectId, expectedRevision, kind }))).toEqual([
    { objectId: movedTo.objectId, expectedRevision: movedTo.revision, kind: undefined },
    { objectId: movedFrom.objectId, expectedRevision: movedFrom.revision, kind: 'tombstone' },
    { objectId: householdLedgerObjectId, expectedRevision: 1, kind: undefined },
  ]);
  expect(index.blocks).toContainEqual(untouched);

  const live = previous.units.filter(({ objectId }) => objectId === untouched.objectId);
  const [rewrite] = publish;

  expect(joinHouseholdLedger(index, [...live, { ...rewrite, revision: 2 }])).toEqual(after);
});

it('preserves unrelated parts even when a block near its size limit gains a row', () => {
  const original = ledger(1600);
  const previous = splitHouseholdLedger(original, id);
  const first = original.expenses[0];
  const after = { ...original, expenses: [...original.expenses, { ...first, id: id() }] };
  const next = splitHouseholdLedger(after, id, previous);

  expect(previous.index.blocks.length).toBeGreaterThan(3);

  for (const reference of previous.index.blocks) {
    const lastPart = previous.index.blocks.filter(({ month }) => month === reference.month).at(-1);

    if (reference.month !== first.date.slice(0, 7) || reference !== lastPart) {
      expect(next.index.blocks).toContainEqual(reference);
      expect(next.units).toContain(previous.units.find(({ objectId }) => objectId === reference.objectId));
    }
  }

  expect(joinHouseholdLedger(next.index, next.units)).toEqual(after);
});

it('checks the new legacy payload limit without rejecting readable history at the old boundary', () => {
  const text = JSON.stringify(base);
  const largerThanWriteLimit = text.padEnd(1_048_573);

  expect(() => requireLegacyHouseholdText(largerThanWriteLimit)).not.toThrow();
  expect(() => requireLegacyHouseholdWriteText(largerThanWriteLimit)).toThrow('household_storage_limit');
  expect(() => requireLegacyHouseholdWriteText(text)).not.toThrow();
});

it('includes the longest account labels in the legacy and block byte budgets', async () => {
  const original = ledger(2 * householdEntryLimit, 2);
  const encoded = JSON.stringify(original);
  const labelled = { ...original, expenses: original.expenses.map((expense) => ({ ...expense, account: maxAccount })) };
  const withLabels = JSON.stringify(labelled);

  expect(Buffer.byteLength(withLabels) - Buffer.byteLength(encoded)).toBe(157 * householdEntryLimit);
  expect(() => requireLegacyHouseholdWriteText(withLabels)).not.toThrow();

  const restored = await readHouseholdLedger(withLabels, async () => undefined);

  expect(JSON.stringify(restored)).toBe(withLabels);

  const before = splitHouseholdLedger(original, id);
  const after = splitHouseholdLedger(joinHouseholdLedger(before.index, before.units), id, before);

  expect(after.index).toEqual(before.index);
  expect(after.units).toHaveLength(before.units.length);
  expect(after.units).toEqual(expect.arrayContaining(before.units));
});

it('keeps pre-account v2 and v3 bytes and the 0.5.0 strict shapes readable', async () => {
  // The relevant strict root and block field lists from mcp-v0.5.0.
  const oldExpense = householdExpenseFields.omit({ accountId: true });
  const oldContribution = householdContributionSchema.omit({ accountId: true });
  const oldHeader = householdLedgerFields.omit({ accounts: true }).extend({
    recurring: z.array(householdRecurringExpenseSchema.omit({ accountId: true })).optional(),
  });
  const oldLedger = oldHeader.extend({
    version: z.literal(2),
    expenses: z.array(oldExpense),
    contributions: z.array(oldContribution),
  });
  const oldIndex = oldHeader.extend({
    version: z.literal(3),
    blocks: z.array(
      z.strictObject({
        objectId: z.uuid(),
        month: z.string(),
        part: z.int(),
        count: z.int(),
        revision: z.int(),
      }),
    ),
  });
  const oldBlock = z.strictObject({
    month: z.string(),
    part: z.int(),
    expenses: z.array(z.tuple([z.int(), oldExpense])),
    contributions: z.array(z.tuple([z.int(), oldContribution])),
  });

  const withLabel = {
    id: id(),
    date: '2026-05-01',
    amountMinor: '90',
    payerId: owner.id,
    description: 'Market',
    account: 'Cash',
  };
  const deposit = { id: id(), date: withLabel.date, amountMinor: '200', memberId: owner.id, note: 'Synthetic deposit' };
  const original = { ...base, expenses: [withLabel], contributions: [deposit] };
  const written = changeHouseholdLedger(original, { kind: 'edit-expense', value: { ...withLabel, amountMinor: '95' } });
  const expected = { ...original, expenses: [{ ...withLabel, amountMinor: '95' }] };
  const text = JSON.stringify(written);

  expect(text).toBe(JSON.stringify(expected));
  expect(oldLedger.parse(JSON.parse(text))).toEqual(expected);

  await expect(readHouseholdLedger(text, async () => undefined)).resolves.toEqual(expected);

  const objectId = id();
  const layout = splitHouseholdLedger(written, () => objectId);
  const expectedIndex = {
    currency: base.currency,
    members: base.members,
    version: 3,
    blocks: [{ objectId, month: '2026-05', part: 1, count: 2, revision: 1 }],
  };
  const expectedBlock = {
    month: '2026-05',
    part: 1,
    expenses: [[0, expected.expenses[0]]],
    contributions: [[0, deposit]],
  };
  const expectedBlockText = JSON.stringify(expectedBlock);

  expect(householdIndexText(layout.index)).toBe(JSON.stringify(expectedIndex));
  expect(layout.units[0].text).toBe(
    padLedgerBlock(expectedBlockText, new TextEncoder().encode(expectedBlockText).length),
  );
  expect(oldIndex.parse(JSON.parse(householdIndexText(layout.index)))).toEqual(expectedIndex);
  expect(oldBlock.parse(JSON.parse(layout.units[0].text))).toEqual(expectedBlock);

  const account = { id: id(), name: 'Shared cash', openingMinor: '0', openingDate: withLabel.date };
  const enabled = changeHouseholdLedger(written, { kind: 'add-account', value: account });

  expect(oldLedger.safeParse(JSON.parse(JSON.stringify(enabled))).success).toBe(false);
  expect(oldIndex.safeParse(splitHouseholdLedger(enabled, id).index).success).toBe(false);
  expect(
    oldBlock.safeParse({ ...expectedBlock, expenses: [[0, { ...withLabel, accountId: account.id }]] }).success,
  ).toBe(false);
});
