import { padLedgerBlock } from '@nive/finance';
import { expect, it } from 'vitest';

import { householdLedgerObjectId } from './household-access';
import { diffHouseholdLedger } from './household-ledger-writes';
import { joinHouseholdLedger, readHouseholdLedger, splitHouseholdLedger } from './household-ledger-codec';
import { createHouseholdLedger, type HouseholdLedger } from './household-ledger';

const id = () => crypto.randomUUID();
const owner = { id: id(), name: 'é'.repeat(80) };
const maxDescription = '\u0000'.repeat(140);
const recurring = {
  id: id(),
  payerId: owner.id,
  description: maxDescription,
  amountMinor: '9'.repeat(18),
  dayOfMonth: 28,
  active: true,
};
const fixtureMonth = (index: number) => ['2026-12', '2026-01', '2025-09'][index % 3];
const base = createHouseholdLedger('MXN', owner);

function ledger(count: number, version: HouseholdLedger['version'] = 3): HouseholdLedger {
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
    recurring: [recurring],
    expenses: Array.from({ length: countExpenses }, (_, index) => ({
      ...entry(index),
      payerId: owner.id,
      description: maxDescription,
      recurringId: recurring.id,
    })),
    contributions: Array.from({ length: count - countExpenses }, (_, index) => ({
      ...entry(index),
      memberId: owner.id,
      note: maxDescription,
    })),
  };
}

it.each([1, 2] as const)('reads legacy v%s without changing the records or loading blocks', async (version) => {
  const entries = ledger(8, version);
  const input = JSON.stringify({
    ...entries,
    ...(version === 2 && { inviteLabels: { [id()]: { name: 'Synthetic invitation' } } }),
  });
  const output = await readHouseholdLedger(input, () => Promise.reject(new Error('unexpected block')));

  expect(output).toEqual(JSON.parse(input));

  await expect(readHouseholdLedger(JSON.stringify(ledger(801, version)), async () => undefined)).rejects.toThrow();
});

it('restores the order, flags and recurring links of 5,000 maximum-width entries', async () => {
  const original = ledger(5000);
  const { index, units } = splitHouseholdLedger(original, id);
  const byId = new Map(units.map((unit) => [unit.objectId, unit]));

  expect(index.blocks.length).toBeGreaterThan(3);

  expect(joinHouseholdLedger(index, [...units].reverse())).toEqual(original);

  await expect(readHouseholdLedger(JSON.stringify(index), async (objectId) => byId.get(objectId))).resolves.toEqual(
    original,
  );

  expect(() => splitHouseholdLedger(ledger(5001), id)).toThrow();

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
