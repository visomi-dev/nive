import { describe, expect, it } from 'vitest';

import { maxExpenseItems, type CategorizedExpenseItem } from './expense-items';
import { maxLedgerMovements } from './ledger-capacity';
import { compareShoppingExpense, shoppingComparisonLineLimit, type ShoppingExpense } from './shopping-comparison';

const item = (name: string, quantity: string, amountMinor: string): CategorizedExpenseItem => ({
  name,
  quantity,
  amountMinor,
});

function receipt(date: string, items: CategorizedExpenseItem[], patch: Partial<ShoppingExpense> = {}): ShoppingExpense {
  return {
    id: date,
    date,
    currency: 'MXN',
    items,
    amountMinor: items.reduce((total, line) => total + BigInt(line.amountMinor), 0n).toString(),
    ...patch,
  };
}

const cream = item('Crema', '1', '4000');
const meat = item('Carne de res', '1', '47500');
const coffee = item('Café', '1', '8000');
const paper = item('Papel higiénico', '1', '7000');
const soap = item('Jabón', '1', '3500');
const shampoo = item('Champú', '1', '7000');
const fortnight = ['2026-01-01', '2026-01-15', '2026-01-29', '2026-02-12', '2026-02-26', '2026-03-12'];
const weekly = ['2026-03-05', '2026-03-12', '2026-03-19'];

describe('compareShoppingExpense', () => {
  it('reconciles three drivers, an absence and other changes with the receipt comparison', () => {
    const dates = ['2026-03-12', '2026-03-14', '2026-03-16', '2026-03-18', '2026-03-20'];
    const soda = item('Refresco', '1', '1000');
    const history = dates.map((date) => receipt(date, [cream, meat, coffee, soda]));
    const today = receipt('2026-03-22', [
      item('  CRÉMA ', '5', '20000'),
      item('Helado', '1', '12000'),
      item('Café', '1', '12500'),
      item('Refresco', '1', '1100'),
    ]);
    const result = compareShoppingExpense(today, history);

    expect(result).toMatchObject({
      status: 'compared',
      headline: true,
      differenceMinor: '-14900',
      usualMinor: '60500',
      comparedMinor: '45600',
      outsideComparisonMinor: '0',
      remainderMinor: '100',
      mostChanged: [
        {
          key: 'crema',
          reason: 'quantity',
          differenceMinor: '16000',
          quantityEffectMinor: '16000',
          priceEffectMinor: '0',
          quantity: '5',
          usualQuantity: '1',
        },
        { key: 'helado', reason: 'first', differenceMinor: '12000' },
        {
          key: 'cafe',
          reason: 'price-up',
          differenceMinor: '4500',
          quantityEffectMinor: '0',
          priceEffectMinor: '4500',
        },
      ],
      missing: { key: 'carne de res', reason: 'missing', differenceMinor: '-47500' },
    });

    if (result.status !== 'compared') {
      throw new Error('Expected comparison');
    }

    expect(result.changes.reduce((sum, change) => sum + BigInt(change.differenceMinor), 0n)).toBe(-14900n);
  });

  it('only expects paper, soap and shampoo every other fortnight', () => {
    const history = fortnight.map((date, index) => receipt(date, index % 2 ? [cream] : [cream, paper, soap, shampoo]));

    expect(compareShoppingExpense(receipt('2026-03-26', [cream, paper, soap, shampoo]), history)).toMatchObject({
      status: 'compared',
      usualMinor: '21500',
      differenceMinor: '0',
      changes: [],
    });
    expect(compareShoppingExpense(receipt('2026-03-26', [cream]), history)).toMatchObject({
      status: 'compared',
      differenceMinor: '-17500',
      missing: { key: 'champu' },
      remainderMinor: '-10500',
    });
    expect(compareShoppingExpense(receipt('2026-03-12', [cream], { id: 'second-shop' }), history)).toMatchObject({
      status: 'nothing-due',
    });
    expect(compareShoppingExpense(receipt('2026-03-12', [cream]), history.slice(0, -1))).toMatchObject({
      status: 'compared',
      changes: [],
    });
  });

  it('uses a corrected cadence and keeps the minimum history and purchase quantity rules', () => {
    const history = fortnight.slice(0, 3).map((date) => receipt(date, [cream, paper]));
    const today = receipt('2026-02-12', [cream]);
    const monthly = new Map([['papel higienico', { cadence: 'monthly' as const }]]);
    const everyTwoWeeks = new Map([['papel higienico', { cadence: 'fortnightly' as const }]]);

    expect(compareShoppingExpense(today, history, monthly)).toMatchObject({
      usualMinor: '4000',
      changes: [],
    });
    expect(compareShoppingExpense(today, history, everyTwoWeeks)).toMatchObject({
      usualMinor: '11000',
      missing: { key: 'papel higienico' },
    });
    expect(compareShoppingExpense(receipt('2026-02-28', [cream]), history, monthly)).toMatchObject({
      usualMinor: '11000',
    });
    expect(
      compareShoppingExpense(today, [receipt(fortnight[0], [cream]), ...history.slice(1)], everyTwoWeeks),
    ).toMatchObject({ usualMinor: '4000', changes: [] });
    expect(
      compareShoppingExpense(
        today,
        [...history, receipt('2026-02-05', [item(paper.name, '2', '14000')])],
        everyTwoWeeks,
      ),
    ).toMatchObject({ usualMinor: '4000', changes: [] });
  });

  it('leaves an occasional item out whether present or absent and preserves the unadjusted result', () => {
    const history = weekly.map((date) => receipt(date, [cream, paper]));
    const today = receipt('2026-03-26', [cream, paper]);
    const overrides = new Map([['papel higienico', { cadence: 'occasional' as const }]]);

    expect(compareShoppingExpense(today, history, overrides)).toMatchObject({
      headline: false,
      usualMinor: '4000',
      comparedMinor: '4000',
      outsideComparisonMinor: '7000',
      changes: [],
    });
    expect(compareShoppingExpense({ ...today, items: [cream], amountMinor: '4000' }, history, overrides)).toMatchObject(
      {
        headline: true,
        changes: [],
      },
    );
    expect(compareShoppingExpense(today, history)).toMatchObject({ headline: true, outsideComparisonMinor: '0' });
  });

  it('excludes all matching lines from a one-off receipt without using the exception on the next receipt', () => {
    const history = weekly.map((date) => receipt(date, [cream, paper]));
    const gift = receipt('2026-03-26', [cream, item('PAPEL HIGIÉNICO', '2', '14000'), paper]);
    const oneOffExpenseIds = new Set([gift.id]);
    const overrides = new Map([['papel higienico', { oneOffExpenseIds }]]);

    expect(compareShoppingExpense(gift, history, overrides)).toMatchObject({
      usualMinor: '4000',
      comparedMinor: '4000',
      outsideComparisonMinor: '21000',
      changes: [],
    });
    expect(compareShoppingExpense(receipt('2026-04-02', [cream, paper]), [...history, gift], overrides)).toMatchObject({
      usualMinor: '11000',
      comparedMinor: '11000',
      changes: [],
    });
    expect(compareShoppingExpense(gift, history)).toMatchObject({ comparedMinor: '25000' });
    expect([...oneOffExpenseIds]).toEqual([gift.id]);
    expect(gift.items?.map(({ name }) => name)).toEqual([cream.name, 'PAPEL HIGIÉNICO', paper.name]);
  });

  it('does not call an item a first purchase after its only earlier purchase was a one-off', () => {
    const history = weekly.map((date) => receipt(date, [cream]));
    const gift = receipt('2026-03-13', [paper]);
    const today = receipt('2026-03-26', [cream, paper]);
    const overrides = new Map([['papel higienico', { oneOffExpenseIds: new Set([gift.id]) }]]);

    expect(compareShoppingExpense(today, [...history, gift], overrides)).toMatchObject({
      comparedMinor: '4000',
      outsideComparisonMinor: '7000',
      changes: [],
    });
  });

  it('puts occasional restocking outside the comparison and delays the next due date', () => {
    const history = fortnight.map((date, index) => receipt(date, index % 2 ? [cream] : [cream, shampoo]));
    const restock = receipt('2026-03-26', [cream, item('Champú', '2', '14000')]);

    expect(compareShoppingExpense(restock, history)).toMatchObject({
      status: 'compared',
      headline: false,
      usualMinor: '11000',
      comparedMinor: '11000',
      outsideComparisonMinor: '7000',
      changes: [],
    });

    const afterRestock = [...history, restock, receipt('2026-04-09', [cream])];

    expect(compareShoppingExpense(receipt('2026-04-23', [cream]), afterRestock)).toMatchObject({
      status: 'compared',
      usualMinor: '4000',
      changes: [],
    });
    expect(compareShoppingExpense(receipt('2026-05-21', [cream]), afterRestock)).toMatchObject({
      status: 'compared',
      missing: { key: 'champu', differenceMinor: '-7000' },
    });
  });

  it('merges same-day history and leaves same-day and next-day follow-up receipts free of false absences', () => {
    const history = weekly.flatMap((date) => [
      receipt(date, [item('Crema', '0.5', '2000'), coffee]),
      receipt(date, [item('crema', '0.5', '2000')], { id: `${date}-extra` }),
    ]);
    const today = receipt('2026-03-26', [cream, coffee]);

    expect(compareShoppingExpense(today, history)).toMatchObject({
      status: 'compared',
      usualMinor: '12000',
      changes: [],
    });
    expect(compareShoppingExpense(receipt(today.date, [cream], { id: 'same-day' }), [...history, today])).toEqual({
      status: 'nothing-due',
    });
    expect(compareShoppingExpense(receipt('2026-03-27', [cream]), [...history, today])).toEqual({
      status: 'nothing-due',
    });
  });

  it('uses decimal quantities and infers the paid unit price when the receipt omits it', () => {
    const history = weekly.map((date) => receipt(date, [item('Tortilla', '0.333', '100')]));
    const today = receipt('2026-03-26', [item('Tortilla', '0.666', '250')]);

    expect(compareShoppingExpense(today, history)).toMatchObject({
      status: 'compared',
      usualMinor: '100',
      differenceMinor: '150',
      mostChanged: [
        {
          reason: 'quantity',
          quantity: '0.666',
          usualQuantity: '0.333',
          differenceMinor: '150',
          quantityEffectMinor: '100',
          priceEffectMinor: '50',
        },
      ],
    });
  });

  it('uses the recent median paid price and ignores changes that cancel at the item level in the highlights', () => {
    const history = weekly.map((date, index) => receipt(date, [index === 1 ? item('Café', '1', '99900') : coffee]));

    expect(compareShoppingExpense(receipt('2026-03-26', [item('Café', '2', '8000')]), history)).toMatchObject({
      status: 'compared',
      mostChanged: [],
      differenceMinor: '0',
      changes: [{ reason: 'quantity', quantityEffectMinor: '8000', priceEffectMinor: '-8000' }],
    });
  });

  it('ignores voids, other currencies, later dates and old revisions, while using the edited record', () => {
    const history = [
      ...weekly.map((date) => receipt(date, [cream, coffee])),
      receipt('2026-03-25', [cream, coffee], { currency: 'USD' }),
      receipt('2026-03-25', [cream, coffee], { id: 'void', voided: true }),
      receipt('2026-03-29', [cream, coffee]),
    ];

    expect(compareShoppingExpense(receipt('2026-03-26', [cream]), history)).toMatchObject({
      status: 'compared',
      missing: { key: 'cafe', differenceMinor: '-8000' },
    });
    const edited = history.map((record) =>
      record.date === weekly[2] ? { ...record, items: [cream], amountMinor: '4000', revisions: [record] } : record,
    );

    expect(compareShoppingExpense(receipt('2026-03-26', [cream]), edited)).toMatchObject({
      status: 'compared',
      changes: [],
      usualMinor: '4000',
    });
  });

  it('uses saved merchant links and keeps receipts without a merchant together', () => {
    const linked = weekly.map((date) => receipt(date, [cream], { merchantId: 'market' }));
    const other = weekly.map((date) => receipt(date, [coffee], { id: `${date}-other`, merchantId: 'other' }));
    const unlinked = weekly.map((date) => receipt(date, [meat], { id: `${date}-unlinked` }));
    const history = [...linked, ...other, ...unlinked];
    const today = receipt('2026-03-26', [cream], { merchantId: 'market' });

    expect(compareShoppingExpense(today, history)).toMatchObject({
      usualMinor: '4000',
      changes: [],
      categoryComparison: new Map([['dairy-eggs', { usual: 4000n, compared: 4000n }]]),
    });
    expect(
      compareShoppingExpense({ ...today, items: [meat], amountMinor: '47500', merchantId: undefined }, history),
    ).toMatchObject({ usualMinor: '47500', changes: [] });
  });

  it('requires distinct purchase days and leaves rare lines and unitemized spend outside the comparison', () => {
    const earlier = weekly.map((date, index) => receipt(date, index ? [cream] : [cream, meat]));
    const today = receipt('2026-03-26', [cream, meat], { amountMinor: '60000' });

    expect(compareShoppingExpense(today, earlier.slice(0, 2))).toEqual({ status: 'insufficient-history' });
    expect(compareShoppingExpense(today, earlier)).toMatchObject({
      status: 'compared',
      headline: false,
      usualMinor: '4000',
      outsideComparisonMinor: '56000',
      changes: [],
    });
    expect(compareShoppingExpense(receipt(today.date, [cream], { amountMinor: '5000' }), earlier)).toMatchObject({
      status: 'compared',
      headline: true,
      outsideComparisonMinor: '1000',
    });
  });

  it('keeps an absent due item in category detail when it usually costs nothing', () => {
    const free = item('Free sample', '1', '0');
    const history = weekly.map((date) => receipt(date, [cream, free]));

    expect(compareShoppingExpense(receipt('2026-03-26', [cream]), history)).toMatchObject({
      status: 'compared',
      differenceMinor: '0',
      missing: { key: 'free sample', differenceMinor: '0' },
    });
  });

  it('measures a capacity-sized Personal history and stops at the line limit', () => {
    const start = Date.UTC(1800, 0, 1);
    const day = (index: number) => new Date(start + index * 86_400_000).toISOString().slice(0, 10);
    const lines = [cream, coffee, soap, meat];
    const extra = lines.map((line) => ({ ...line, name: `Extra ${line.name}` }));
    const history = Array.from({ length: maxLedgerMovements - 1 }, (_, index) =>
      receipt(day(index), index === 0 ? [...lines, ...extra] : lines),
    );
    const current = receipt(day(maxLedgerMovements - 1), lines);
    const startTime = performance.now();
    const result = compareShoppingExpense(current, history);
    const elapsed = performance.now() - startTime;

    console.info(
      `Shopping comparison at ${history.length + 1} receipts / ${shoppingComparisonLineLimit} historical lines: ${elapsed.toFixed(1)} ms`,
    );
    expect(result).toMatchObject({ status: 'compared', differenceMinor: '0' });

    const dense = Array.from({ length: maxExpenseItems }, () => cream);
    const overLimit = Array.from({ length: shoppingComparisonLineLimit / maxExpenseItems + 1 }, (_, index) =>
      receipt(day(index), dense),
    );

    expect(compareShoppingExpense(current, overLimit)).toEqual({ status: 'limited-history' });
  });
});
