import { groupShoppingItems } from '@nive/finance';
import { expect, it } from 'vitest';

import { diffHouseholdLedger } from './household-ledger-writes';
import {
  householdIndexText,
  joinHouseholdLedger,
  readHouseholdLedger,
  splitHouseholdLedger,
} from './household-ledger-codec';
import {
  changeHouseholdLedger,
  createHouseholdLedger,
  parseHouseholdLedger,
  planHouseholdLedger,
} from './household-ledger';
import { replayHouseholdTicks } from './household-checklist';
import { householdMonths } from './household-months';
import {
  createPurchaseInput,
  householdGroups,
  householdPurchasePlan,
  maxHouseholdPlanItems,
  maxHouseholdPurchases,
  maxPurchaseItems,
  purchaseEstimate,
  purchaseItemEstimate,
  type PlannedPurchase,
} from './household-purchases';

const id = () => crypto.randomUUID();
const owner = { id: id(), name: 'Synthetic owner' };
const base = createHouseholdLedger('MXN', owner);
const purchaseId = id();
const item = { id: id(), name: 'Beans', quantity: '1.125', unit: 'kg', unitPriceMinor: '100' };
const unpriced = { id: id(), name: 'Tortillas', quantity: '1' };
const purchase = { id: purchaseId, date: '2028-02-16', name: 'Market', group: 'Groceries', items: [item, unpriced] };
const start = () => changeHouseholdLedger(base, { kind: 'create-purchase', value: purchase });
const record = {
  kind: 'record-purchase',
  id: purchaseId,
  expenseId: id(),
  date: purchase.date,
  payerId: owner.id,
  amountMinor: '125',
} as const;

it('multiplies decimal quantities exactly and rounds each half minor unit up', () => {
  expect(purchaseItemEstimate(item)).toBe(113n);
  expect(purchaseItemEstimate({ ...item, quantity: '1.124' })).toBe(112n);
  expect(purchaseItemEstimate({ ...item, quantity: '999999.999', unitPriceMinor: '999999999999999999' })).toBe(
    999999998999999999000000n,
  );
  expect(purchaseItemEstimate(unpriced)).toBeUndefined();

  const row = start().plannedPurchases![0];

  expect(purchaseEstimate({ ...row, manualEstimateMinor: '250' })).toBe(113n);
  expect(purchaseEstimate({ ...row, items: row.items.slice(1), manualEstimateMinor: '250' })).toBe(250n);
  expect(purchaseEstimate({ ...row, items: row.items.slice(1) })).toBeUndefined();
  expect(
    purchaseEstimate({ ...row, items: [{ ...row.items[0], unitPriceMinor: '0' }], manualEstimateMinor: '250' }),
  ).toBe(0n);

  expect(createPurchaseInput.parse({ ...purchase, items: [{ id: id(), name: 'Beans' }] }).items[0].quantity).toBe('1');
  for (const quantity of ['0', '-1', '0.0001', '1000000', 1.5]) {
    expect(createPurchaseInput.safeParse({ ...purchase, items: [{ ...item, quantity }] }).success).toBe(false);
  }
});

it('derives half-month boundaries, group subtotals and remaining estimate from purchase dates', () => {
  const input = planHouseholdLedger(start(), true, (apply) => {
    apply({
      kind: 'create-purchase',
      value: { ...purchase, id: id(), date: '2028-02-15', items: [], manualEstimateMinor: '900' },
    });
    apply({
      kind: 'create-purchase',
      value: { ...purchase, id: id(), date: '2028-02-29', items: [], manualEstimateMinor: '300' },
    });
    apply({
      kind: 'create-purchase',
      value: { ...purchase, id: id(), date: '2028-02-20', items: [], group: undefined, manualEstimateMinor: '75' },
    });
    apply(record);
  });

  expect(householdPurchasePlan(input, '2028-02-29')).toMatchObject({
    period: { start: '2028-02-16', end: '2028-02-29' },
    estimateMinor: '488',
    leftMinor: '363',
    groups: [
      { group: 'Groceries', estimateMinor: '413', leftMinor: '288' },
      { estimateMinor: '75', leftMinor: '75' },
    ],
    purchases: [{ date: '2028-02-16', differenceMinor: '12' }, { date: '2028-02-20' }, { date: '2028-02-29' }],
  });
  expect(householdPurchasePlan(input, '2028-02-15')).toMatchObject({
    period: { start: '2028-02-01', end: '2028-02-15' },
    estimateMinor: '900',
  });
  expect(householdGroups(input)).toEqual(['Groceries']);
});

it('limits archived and active purchases and items, including a combined plan', () => {
  const row = start().plannedPurchases![0];
  const purchases: PlannedPurchase[] = Array.from({ length: maxHouseholdPurchases }, (_, index) => ({
    ...row,
    id: id(),
    archived: index % 2 === 0,
    items: [],
  }));
  const filled = { ...base, plannedPurchases: purchases };

  expect(() => parseHouseholdLedger(filled)).not.toThrow();
  expect(() => changeHouseholdLedger(filled, { kind: 'create-purchase', value: purchase })).toThrow(
    'household_purchase_limit',
  );

  const over = Array.from({ length: maxPurchaseItems + 1 }, () => ({ ...item, id: id(), done: false }));

  expect(() => parseHouseholdLedger({ ...base, plannedPurchases: [{ ...row, items: over }] })).toThrow();

  const groups = Array.from({ length: Math.ceil(maxHouseholdPlanItems / maxPurchaseItems) }, (_, index) => ({
    ...row,
    archived: true,
    id: id(),
    items: over.slice(0, Math.min(maxPurchaseItems, maxHouseholdPlanItems - index * maxPurchaseItems)),
  }));
  const atLimit = { ...base, plannedPurchases: groups };

  expect(() => parseHouseholdLedger(atLimit)).not.toThrow();
  expect(() => changeHouseholdLedger(atLimit, { kind: 'create-purchase', value: purchase })).toThrow(
    'household_purchase_items_limit',
  );
});

it.each([2, 3] as const)('records exactly one linked expense, and voiding it reopens the purchase (v%i)', (version) => {
  const input = { ...start(), version };
  const saved = changeHouseholdLedger(input, record);

  expect(saved.expenses).toEqual([
    {
      id: record.expenseId,
      description: 'Market',
      group: 'Groceries',
      date: record.date,
      payerId: owner.id,
      amountMinor: '125',
    },
  ]);
  expect(saved.plannedPurchases?.[0].expenseId).toBe(record.expenseId);
  expect(() => changeHouseholdLedger(saved, { ...record, expenseId: id() })).toThrow('household_purchase_unavailable');
  expect(input.expenses).toHaveLength(0);

  const reopened = changeHouseholdLedger(saved, { kind: 'void-expense', id: record.expenseId });

  expect(reopened.plannedPurchases?.[0].expenseId).toBeUndefined();
  expect(reopened.expenses[0].voided).toBe(true);
  expect(changeHouseholdLedger(reopened, { ...record, expenseId: id() }).expenses).toHaveLength(2);
  expect(householdMonths(reopened)).toEqual([{ month: '2028-02', spentMinor: '0', contributedMinor: '0' }]);
});

it('repeats into a different half-month with fresh ticks and a market estimate based on the recorded total', () => {
  const input = planHouseholdLedger(base, true, (apply) => {
    apply({ kind: 'create-purchase', value: { ...purchase, manualEstimateMinor: '90', items: [unpriced] } });
    apply({ kind: 'tick-purchase-item', id: purchaseId, itemId: unpriced.id, done: true });
    apply(record);
    apply({ kind: 'archive-purchase', id: purchaseId, archived: true });
  });
  const repeat = { kind: 'repeat-purchase', id: purchaseId, newId: id(), date: '2028-03-01' } as const;

  expect(() => changeHouseholdLedger(input, { ...repeat, date: '2028-02-29' })).toThrow(
    'household_purchase_repeat_period',
  );
  const copied = changeHouseholdLedger(input, repeat);

  expect(copied.plannedPurchases?.[1]).toEqual({
    ...input.plannedPurchases?.[0],
    id: repeat.newId,
    date: repeat.date,
    expenseId: undefined,
    archived: false,
    manualEstimateMinor: '125',
    items: [{ ...unpriced, done: false }],
  });

  const priced = changeHouseholdLedger(start(), record);

  expect(changeHouseholdLedger(priced, repeat).plannedPurchases?.[1].manualEstimateMinor).toBeUndefined();
  expect(householdPurchasePlan(copied, purchase.date).estimateMinor).toBe('90');
});

it('preserves ticks when rebasing item and purchase edits on the synced plan', () => {
  const input = { ...start(), version: 3 as const };
  const layout = splitHouseholdLedger(input, id);
  const first = changeHouseholdLedger(input, {
    kind: 'tick-purchase-item',
    id: purchaseId,
    itemId: item.id,
    done: true,
  });
  const stale = changeHouseholdLedger(input, {
    kind: 'tick-purchase-item',
    id: purchaseId,
    itemId: unpriced.id,
    done: true,
  });

  expect(diffHouseholdLedger(layout, first, 1, id).publish.map(({ expectedRevision }) => expectedRevision)).toEqual([
    1,
  ]);
  expect(diffHouseholdLedger(layout, stale, 1, id).publish.map(({ expectedRevision }) => expectedRevision)).toEqual([
    1,
  ]);
  const fresh = joinHouseholdLedger(splitHouseholdLedger(first, id).index, []);
  const next = planHouseholdLedger(fresh, false, (apply) => {
    apply({ kind: 'tick-purchase-item', id: purchaseId, itemId: unpriced.id, done: true });
    apply({ kind: 'edit-purchase-item', id: purchaseId, item: { ...item, quantity: '2' } });
    apply({ kind: 'edit-purchase', id: purchaseId, changes: { group: null } });
  });

  expect(next.plannedPurchases?.[0]).toMatchObject({ items: [{ done: true, quantity: '2' }, { done: true }] });
  expect(next.plannedPurchases?.[0].group).toBeUndefined();
  const removed = changeHouseholdLedger(next, { kind: 'remove-purchase-item', id: purchaseId, itemId: item.id });

  expect(removed.plannedPurchases?.[0].items).toEqual([{ ...unpriced, done: true }]);
});

it('reads expense items and keeps them through edits, voids and both codecs', async () => {
  const saved = changeHouseholdLedger(start(), record);
  const items = [{ name: 'Beans', quantity: '1.125', amountMinor: '113', unitPriceMinor: '100' }];
  const populated = { ...saved, expenses: [{ ...saved.expenses[0], items }] };
  const text = JSON.stringify(populated);
  const reopened = await readHouseholdLedger(text, async () => undefined);

  expect(reopened).toEqual(populated);
  const { index, units } = splitHouseholdLedger(reopened, id);

  expect(joinHouseholdLedger(index, units).expenses[0].items).toEqual(items);
  const value = { ...saved.expenses[0], group: null, amountMinor: '114' };
  const edited = changeHouseholdLedger(reopened, { kind: 'edit-expense', value });

  expect(edited.expenses[0].items).toEqual(items);
  expect(edited.expenses[0].group).toBeUndefined();
  expect(() =>
    changeHouseholdLedger(reopened, { kind: 'edit-expense', value: { ...value, amountMinor: '112' } }),
  ).toThrow('expense_items_total');
  expect(changeHouseholdLedger(edited, { kind: 'void-expense', id: value.id }).expenses[0].items).toEqual(items);
  expect(() =>
    parseHouseholdLedger({ ...populated, expenses: [{ ...populated.expenses[0], amountMinor: 'invalid' }] }),
  ).toThrow();
});

it('keeps the old v2 and v3 serialized shape without the optional fields', async () => {
  const legacy =
    '{"version":2,"currency":"MXN","members":[{"id":"11111111-1111-4111-8111-111111111111","name":"Test owner"}],"expenses":[],"contributions":[]}';
  const indexText =
    '{"currency":"MXN","members":[{"id":"11111111-1111-4111-8111-111111111111","name":"Test owner"}],"version":3,"blocks":[]}';
  const ledger = await readHouseholdLedger(legacy, async () => undefined);

  expect(JSON.stringify(ledger)).toBe(legacy);
  const layout = splitHouseholdLedger(ledger, id);

  expect(householdIndexText(layout.index)).toBe(indexText);
});

it('lists months newest first with spending and contributions calculated independently', () => {
  const input = changeHouseholdLedger(changeHouseholdLedger(start(), record), {
    kind: 'add-contribution',
    value: { id: id(), date: '2028-03-01', amountMinor: '1100', memberId: owner.id },
  });

  expect(householdMonths(input)).toEqual([
    { month: '2028-03', spentMinor: '0', contributedMinor: '1100' },
    { month: '2028-02', spentMinor: '125', contributedMinor: '0' },
  ]);
});

it('frees slots for archived or recorded purchases while keeping their existing expenses', () => {
  const saved = changeHouseholdLedger(start(), record);
  const archived = changeHouseholdLedger(saved, { kind: 'archive-purchase', id: purchaseId, archived: true });
  const deleted = changeHouseholdLedger(archived, { kind: 'delete-purchase', id: purchaseId });

  expect(deleted.plannedPurchases).toHaveLength(0);
  expect(deleted.expenses).toEqual(saved.expenses);
  expect(householdMonths(deleted)).toEqual(householdMonths(saved));
});

it('rejects controls and lone surrogates in new fields without constraining old descriptions', () => {
  for (const invalid of ['A\tB', 'A\u0085B', 'A\udc00B', 'A\n']) {
    expect(createPurchaseInput.safeParse({ ...purchase, name: invalid }).success).toBe(false);
    expect(createPurchaseInput.safeParse({ ...purchase, group: invalid }).success).toBe(false);
    expect(createPurchaseInput.safeParse({ ...purchase, items: [{ ...item, unit: invalid }] }).success).toBe(false);
    expect(createPurchaseInput.safeParse({ ...purchase, items: [{ ...item, name: invalid }] }).success).toBe(false);
  }

  expect(
    changeHouseholdLedger(base, {
      kind: 'add-expense',
      value: { id: id(), payerId: owner.id, date: record.date, amountMinor: '25', description: 'A\tB' },
    }).expenses[0].description,
  ).toBe('A\tB');
});

it('replays pending intents on the latest checklist and drops only removed items', () => {
  const current = changeHouseholdLedger(start(), {
    kind: 'tick-purchase-item',
    id: purchaseId,
    itemId: item.id,
    done: true,
  });
  const missing = id();
  const replayed = replayHouseholdTicks(current, [
    { kind: 'tick-purchase-item', id: purchaseId, itemId: missing, done: true },
    { kind: 'tick-purchase-item', id: purchaseId, itemId: unpriced.id, done: true },
  ]);

  expect(replayed.plannedPurchases?.[0].items.map(({ id: itemId, done }) => [itemId, done])).toEqual([
    [item.id, true],
    [unpriced.id, true],
  ]);
  expect(
    replayHouseholdTicks(replayed, [{ kind: 'tick-purchase-item', id: purchaseId, itemId: missing, done: false }]),
  ).toBe(replayed);
});

it('copies only ticked priced lines that fit the amount paid', () => {
  const withUnticked = changeHouseholdLedger(start(), {
    kind: 'add-purchase-item',
    id: purchaseId,
    item: { id: id(), name: 'Synthetic cheese', quantity: '1', unitPriceMinor: '250' },
  });
  const checked = changeHouseholdLedger(withUnticked, {
    kind: 'tick-purchase-item',
    id: purchaseId,
    itemId: item.id,
    done: true,
  });
  const checkedWithoutPrice = changeHouseholdLedger(checked, {
    kind: 'tick-purchase-item',
    id: purchaseId,
    itemId: unpriced.id,
    done: true,
  });
  const paid = changeHouseholdLedger(checkedWithoutPrice, { ...record, amountMinor: '500' });
  const under = changeHouseholdLedger(checkedWithoutPrice, { ...record, amountMinor: '1' });

  expect(paid.expenses[0].items).toEqual([
    { name: item.name, quantity: item.quantity, unitPriceMinor: item.unitPriceMinor, amountMinor: '113' },
  ]);
  expect(under.expenses[0].items).toBeUndefined();
  expect(changeHouseholdLedger(start(), record).expenses[0].items).toBeUndefined();
});

it('keeps the old serialized purchase bytes when category is automatic', () => {
  const ledger = start();
  const automatic = changeHouseholdLedger(ledger, {
    kind: 'edit-purchase-item',
    id: purchaseId,
    item: { ...item, category: 'automatic' },
  });
  const originalJson = `"items":[{"id":"${item.id}","name":"Beans","quantity":"1.125","unitPriceMinor":"100","unit":"kg","done":false},{"id":"${unpriced.id}","name":"Tortillas","quantity":"1","done":false}]`;
  const before = householdIndexText(splitHouseholdLedger(ledger, id).index);

  expect(before).toContain(originalJson);
  expect(householdIndexText(splitHouseholdLedger(automatic, id).index)).toBe(before);
  expect(automatic.plannedPurchases?.[0].items[0]).not.toHaveProperty('category');
});

it('preserves an unfamiliar category through an edit, tick, repeat and recorded purchase', () => {
  const categorized = changeHouseholdLedger(start(), {
    kind: 'edit-purchase-item',
    id: purchaseId,
    item: { ...item, category: 'future-goods' },
  });
  const renamed = changeHouseholdLedger(categorized, {
    kind: 'edit-purchase-item',
    id: purchaseId,
    item: { ...item, name: 'Rice' },
  });
  const checked = changeHouseholdLedger(renamed, {
    kind: 'tick-purchase-item',
    id: purchaseId,
    itemId: item.id,
    done: true,
  });
  const repeated = changeHouseholdLedger(checked, {
    kind: 'repeat-purchase',
    id: purchaseId,
    newId: id(),
    date: '2028-03-01',
  });
  const recorded = changeHouseholdLedger(repeated, record);
  const [original, copy] = recorded.plannedPurchases!;

  expect(original.items[0]).toMatchObject({ category: 'future-goods', done: true });
  expect(copy.items[0]).toMatchObject({ category: 'future-goods', done: false });
  expect(groupShoppingItems(original.items, purchaseItemEstimate)).toEqual([
    { category: 'bakery', items: [original.items[1]] },
    { category: 'uncategorized', items: [original.items[0]], subtotal: 113n },
  ]);
});
