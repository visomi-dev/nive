import { performance } from 'node:perf_hooks';

import { expect, it } from 'vitest';

import { importDigest, type ImportBatch } from './imports';
import {
  addAccount,
  editMovement,
  emptyLedger,
  LedgerUpgradeRequired,
  parseLedger,
  postMovement,
  voidMovement,
} from './ledger';
import { maxLedgerMovements } from './ledger-capacity';
import { maxMerchants, merchantInput, merchantMatcher, merchantReports } from './merchants';
import {
  joinPersonalLedger,
  parsePersonalLedgerIndex,
  readPersonalLedgerBlock,
  splitPersonalLedger,
} from './personal-ledger-codec';
import { changePersonalMerchants, personalMerchantExpenses } from './personal-merchants';

const id = () => crypto.randomUUID();
const accountId = id();
const usdId = id();
const merchantId = id();
const otherId = id();
const expenseId = id();
const rfc = { country: 'MX', type: 'RFC', number: 'ABC010101AB1' };
const name = 'Synthetic shop';
const base = () =>
  addAccount(
    addAccount(emptyLedger(), accountId, {
      currency: 'MXN',
      name: 'Synthetic MXN',
      openingMinor: '0',
    }),
    usdId,
    { currency: 'USD', name: 'Synthetic USD', openingMinor: '0' },
  );
const expense = { kind: 'expense', accountId, date: '2026-01-02', amountMinor: '120', note: name } as const;
const add = (ledger = base()) =>
  changePersonalMerchants(
    ledger,
    {
      kind: 'add',
      value: { name, aliases: ['Synthetic alias'], identifications: [rfc] },
    },
    merchantId,
  );

it('keeps a full archived directory readable at the merchant version and still enforces capacity', () => {
  const merchants = Array.from({ length: maxMerchants }, () => ({ id: id(), name, archived: true as const }));
  const ledger = parseLedger({ ...base(), merchants });
  const { index } = splitPersonalLedger(ledger, id);

  expect(index.version).toBe(6);
  expect(joinPersonalLedger(index, []).merchants).toEqual(merchants);
  expect(() => add(ledger)).toThrow('merchant_limit');
  expect(() =>
    editMovement(postMovement(ledger, expenseId, expense), expenseId, { note: 'Renamed expense' }),
  ).not.toThrow();
});

it('validates supported countries, RFCs and bounds, and preserves foreign identifier spelling', () => {
  const parsed = merchantInput.parse({
    name,
    identifications: [
      { country: 'mx', type: 'rfc', number: ' abc010101ab1 ' },
      { country: 'CA', type: 'Registry', number: 'ab 123' },
    ],
  });

  expect(parsed.identifications).toEqual([rfc, { country: 'CA', type: 'Registry', number: 'ab 123' }]);
  expect(merchantInput.safeParse({ name: 'x'.repeat(141) }).success).toBe(false);
  expect(merchantInput.safeParse({ name, aliases: Array(9).fill('Alias') }).success).toBe(false);
  expect(merchantInput.safeParse({ name, identifications: [{ ...rfc, country: 'ZZ' }] }).success).toBe(false);
  expect(merchantInput.safeParse({ name, identifications: [{ ...rfc, number: 'invalid' }] }).success).toBe(false);
});

it('links only unique active identifications and suggests aliases, names and shared identifications', () => {
  const ca = { country: 'CA', type: 'Registry', number: 'ab 123' };
  const shared = { id: otherId, name: 'Another shop', identifications: [rfc] };
  const generic = ['XAXX010101000', 'XEXX010101000'].map((number) => ({ ...rfc, number }));
  const original = { id: merchantId, name, aliases: ['Synthetic alias'], identifications: [rfc, ca, ...generic] };
  const match = merchantMatcher([original, { ...shared, archived: true }]);

  expect(match({ identification: rfc })).toEqual({ automatic: merchantId, suggestions: [] });
  expect(match({ name }).suggestions).toEqual([{ merchantId, reason: 'name' }]);
  expect(match({ name: 'SYNTHETIC ALIAS' }).suggestions).toEqual([{ merchantId, reason: 'alias' }]);
  expect(match({ identification: { ...ca, type: 'REGISTRY', number: 'AB 123' } }).automatic).toBe(merchantId);
  expect(match({})).toEqual({ suggestions: [] });
  for (const identification of generic) {
    expect(match({ identification })).toEqual({ suggestions: [] });
  }

  expect(merchantMatcher([original, shared])({ identification: rfc }).suggestions).toEqual([
    { merchantId, reason: 'shared_identification' },
    { merchantId: otherId, reason: 'shared_identification' },
  ]);
});

it('archives and restores suggestions, merges current and voided links, and records link revisions', () => {
  const voidedId = id();
  const initial = postMovement(postMovement(add(), expenseId, { ...expense, merchantId }), voidedId, {
    ...expense,
    merchantId,
  });
  const next = changePersonalMerchants(
    initial,
    {
      kind: 'add',
      value: { name: 'Another shop', aliases: [name], identifications: [rfc] },
    },
    otherId,
  );
  const archived = changePersonalMerchants(next, { kind: 'archive', merchantId }, id());

  expect(merchantMatcher(archived.merchants)({ identification: rfc }).automatic).toBe(otherId);
  expect(archived.movements).toEqual(next.movements);
  const restored = changePersonalMerchants(archived, { kind: 'restore', merchantId }, id());

  expect(merchantMatcher(restored.merchants)({ identification: rfc }).suggestions).toHaveLength(2);
  const merged = changePersonalMerchants(
    voidMovement(restored, voidedId),
    {
      kind: 'merge',
      merchantId,
      intoMerchantId: otherId,
    },
    id(),
  );

  expect(merged.merchants).toMatchObject([
    { id: merchantId, archived: true },
    {
      aliases: [name, 'Synthetic alias'],
      identifications: [rfc],
    },
  ]);
  expect(merged.movements.map(({ movement }) => movement)).toEqual(
    restored.movements.map(({ movement }) => ({ ...movement, merchantId: otherId })),
  );
  const unlinked = editMovement(merged, expenseId, { merchantId: null });

  expect(unlinked.movements[0].revisions?.map(({ movement }) => movement)).toMatchObject([
    { merchantId },
    { merchantId: otherId },
  ]);
  expect(unlinked.movements[0].movement).not.toHaveProperty('merchantId', otherId);
});

it('preserves existing index and block bytes and round trips merchant links across index versions', () => {
  const original = postMovement(base(), expenseId, expense);
  const layout = splitPersonalLedger(original, id);

  expect(JSON.stringify(layout.index)).toEqual(
    JSON.stringify({
      budgets: [],
      version: 5,
      accounts: original.accounts,
      blocks: layout.blocks.map(({ reference }) => reference),
    }),
  );
  expect(layout.blocks[0].text.trimEnd()).toContain(JSON.stringify(original.movements[0]));
  const withMerchant = changePersonalMerchants(
    add(original),
    {
      kind: 'link',
      links: [{ expenseId, merchantId }],
    },
    id(),
  );
  const upgraded = splitPersonalLedger(withMerchant, id, layout);
  const root = parsePersonalLedgerIndex(JSON.stringify(upgraded.index));
  const blocks = upgraded.blocks.map(({ reference, text }) => readPersonalLedgerBlock(reference, text));

  expect(root.version).toBe(6);
  expect(joinPersonalLedger(root, blocks)).toEqual(withMerchant);
  expect(parseLedger(JSON.parse(JSON.stringify(withMerchant)))).toEqual(withMerchant);
  expect(() => parsePersonalLedgerIndex(JSON.stringify({ ...root, version: 7 }))).toThrow(LedgerUpgradeRequired);
  expect(() => joinPersonalLedger({ ...root, version: 5 }, blocks)).toThrow('ledger_block_invalid');
  expect(splitPersonalLedger(original, id, layout)).toEqual(layout);
});

it('does not change an existing import receipt digest when the issuer becomes available', async () => {
  const batch: ImportBatch = {
    requestId: id(),
    groups: [
      {
        account: { id: accountId },
        rows: [
          {
            source: { format: 'cfdi', reference: id(), row: 1 },
            cfdi: { type: 'standalone' },
            kind: 'expense',
            date: expense.date,
            amountMinor: '120',
            currency: 'MXN',
            note: expense.note,
            category: null,
            needsReview: false,
          },
        ],
        budgets: [],
      },
    ],
  };
  const savedDigest = await importDigest(batch);
  const row = batch.groups[0].rows[0];

  batch.groups[0].rows[0] = { ...row, merchantIssuer: { rfc: rfc.number, name } };

  const replayDigest = await importDigest(batch);

  expect(replayDigest).toBe(savedDigest);
});

it('counts by currency and month, groups items and excludes voids', () => {
  const first = postMovement(add(), expenseId, {
    ...expense,
    merchantId,
    items: [{ name: 'Café', amountMinor: '70', quantity: '1.25' }],
  });
  const usd = postMovement(first, id(), {
    ...expense,
    accountId: usdId,
    merchantId,
    items: [{ name: 'Cafe', amountMinor: '10', quantity: '1' }],
  });
  const without = postMovement(usd, id(), { ...expense, date: '2026-02-01' });
  const results = merchantReports(personalMerchantExpenses(without));

  expect(results).toMatchObject([
    {
      merchantId,
      currency: 'MXN',
      amountMinor: '120',
      purchases: 1,
      withoutItemsMinor: '50',
      items: [{ name: 'Café', amountMinor: '70', quantityThousandths: '1250' }],
    },
    { merchantId, currency: 'USD', amountMinor: '120', purchases: 1 },
    { merchantId: null, currency: 'MXN', amountMinor: '120', purchases: 1, months: [{ month: '2026-02' }] },
  ]);
  expect(merchantReports(personalMerchantExpenses(voidMovement(without, expenseId)))).toHaveLength(2);
});

it('times the report at the Personal movement limit with exact integers', () => {
  const ledger = add();
  const movements = Array.from({ length: maxLedgerMovements }, () => ({
    id: id(),
    movement: { ...expense, merchantId, amountMinor: '999999999999999999' },
  }));
  const started = performance.now();
  const result = merchantReports(personalMerchantExpenses({ ...ledger, movements }));
  const elapsed = performance.now() - started;

  expect(result[0]).toMatchObject({
    purchases: maxLedgerMovements,
    amountMinor: (BigInt(maxLedgerMovements) * 999999999999999999n).toString(),
  });
  process.stdout.write(`Merchant report at ${maxLedgerMovements} movements: ${elapsed.toFixed(1)} ms\n`);
});
