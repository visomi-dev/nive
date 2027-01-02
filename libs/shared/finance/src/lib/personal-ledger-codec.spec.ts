import { createHash } from 'node:crypto';

import { maxVaultPlaintextBytes, type DataEnvelope } from '@visomi-stack/shared-db';

import {
  addAccount,
  editMovement,
  emptyLedger,
  LedgerUpgradeRequired,
  parseLedger,
  personalLedgerObjectId,
  postMovement,
  setAccountBalance,
  type Ledger,
} from './ledger';
import { LedgerMovementLimit, maxLedgerMovements } from './ledger-capacity';
import {
  joinPersonalLedger,
  LedgerBlockRevisionConflict,
  ledgerBlockPadding,
  LedgerStorageLimit,
  loadPersonalLedgerBlocks,
  maxLedgerBlockBytes,
  parsePersonalLedgerIndex,
  readPersonalLedgerBlock,
  splitPersonalLedger,
} from './personal-ledger-codec';
import {
  diffPersonalLedger,
  personalLedgerWriteCapacity,
  reuseStagedPersonalLedgerBlocks,
} from './personal-ledger-writes';

const id = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const ids = () => {
  let n = 90_000;

  return () => id(n++);
};
const cash = id(0);
const movement = (n: number, month = '2026-01', note = 'Synthetic'): Ledger['movements'][number] => ({
  id: id(n),
  category: 'Books',
  movement: { accountId: cash, kind: 'expense', amountMinor: '100', date: `${month}-01`, note },
});
const ledger = (movements: Ledger['movements']): Ledger => ({
  ...addAccount(emptyLedger(), cash, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }),
  movements,
});

it('writes the same Personal index and padded block bytes as 0.8.0 for an ordinary edit', () => {
  const before = postMovement(ledger([]), id(1), {
    kind: 'expense',
    accountId: cash,
    amountMinor: '100',
    date: '2026-01-01',
    note: 'Synthetic expense',
  });
  const previous = splitPersonalLedger(before, () => id(10));
  const after = editMovement(before, id(1), { amountMinor: '125', note: 'Synthetic correction' });
  const plan = diffPersonalLedger(previous, after, 1, () => id(11));

  expect(createHash('sha256').update(JSON.stringify(plan)).digest('hex')).toBe(
    '8e90de557a7380450ea87c5db6c2b058e8c9c769e8abb7332a49437ba407338d',
  );
});

it('preserves movement order, Unicode, other ledger fields and totals through padded storage', async () => {
  const value = {
    ...ledger([movement(1, '2026-02'), movement(2, '2026-01', 'Café 🧾'), movement(3, '2026-02')]),
    imports: [{ id: id(4), digest: 'a'.repeat(64), finalPlanDigest: 'b'.repeat(64) }],
  };
  const { index, blocks } = splitPersonalLedger(value, ids());

  expect(index.version).toBe(5);
  expect(index).not.toHaveProperty('imports');
  expect(blocks.filter((block) => 'totals' in block).flatMap(({ totals }) => totals)).toEqual([
    ['2026-01', cash, 'Books', '0', '100', '0'],
    ['2026-02', cash, 'Books', '0', '200', '0'],
  ]);
  expect(index).not.toHaveProperty('movements');
  const stored = new Map(blocks.map(({ reference, text }) => [reference.objectId, { text, revision: 1 }]));
  const decoded = await loadPersonalLedgerBlocks(parsePersonalLedgerIndex(JSON.stringify(index)), async (objectId) =>
    stored.get(objectId)!,
  );

  expect(joinPersonalLedger(index, decoded.blocks)).toEqual(value);
  for (const block of blocks) {
    expect(new TextEncoder().encode(block.text).length).toBe(ledgerBlockPadding);
  }

  expect(() => readPersonalLedgerBlock(blocks[0].reference, blocks[0].text.trimEnd())).toThrow('ledger_block_invalid');

  await expect(
    loadPersonalLedgerBlocks(index, async (objectId) => ({
      ...stored.get(objectId)!,
      revision: 2,
    })),
  ).rejects.toThrow(LedgerBlockRevisionConflict);
});

it('publishes a corrected opening in the existing index without replacing movement or receipt blocks', () => {
  const value = {
    ...ledger([movement(1)]),
    imports: [{ id: id(4), digest: 'a'.repeat(64), finalPlanDigest: 'b'.repeat(64) }],
  };
  const allocate = ids();
  const previous = splitPersonalLedger(value, allocate);
  const updated = setAccountBalance(value, cash, '171720', '2026-01-01');
  const { stage, publish, retire } = diffPersonalLedger(previous, updated, 7, allocate);

  expect(stage).toEqual([]);
  expect(retire).toEqual([]);
  expect(publish).toHaveLength(1);
  expect(publish[0]).toMatchObject({ objectId: personalLedgerObjectId, expectedRevision: 7 });

  const index = parsePersonalLedgerIndex(publish[0].text);

  expect(index.blocks).toEqual(previous.index.blocks);
  expect(joinPersonalLedger(index, previous.blocks)).toEqual(updated);
});

it('splits a busy month by UTF-8 bytes and accepts the full personal movement cap', () => {
  const value = ledger(
    Array.from({ length: maxLedgerMovements }, (_, n) => movement(n + 1, '2026-01', '🎟'.repeat(60))),
  );
  const layout = splitPersonalLedger(value, ids());

  expect(layout.blocks.length).toBeGreaterThan(25);
  expect(layout.blocks.map(({ reference }) => reference.part)).toEqual(layout.blocks.map((_, i) => i + 1));
  expect(layout.blocks.every(({ text }) => new TextEncoder().encode(text).length <= maxLedgerBlockBytes)).toBe(true);
  expect(joinPersonalLedger(layout.index, layout.blocks).movements).toEqual(value.movements);
  expect(() => splitPersonalLedger({ ...value, movements: [...value.movements, movement(80_000)] }, ids())).toThrow(
    LedgerMovementLimit,
  );
});

it('migrates a legacy movement that fills the last vault padding frame', () => {
  const record = movement(1, '2026-01', 'L'.repeat(140));
  const revision = { revision: 0, movement: record.movement };
  const ceiling = maxVaultPlaintextBytes - 1024;
  const count = Math.floor((ceiling - JSON.stringify(ledger([record])).length) / (JSON.stringify(revision).length + 1));

  record.revisions = Array.from({ length: count }, () => revision);

  const layout = splitPersonalLedger(ledger([record]), ids());
  const [block] = layout.blocks;

  expect(block.text.length + 4).toBe(maxVaultPlaintextBytes);
  expect(readPersonalLedgerBlock(block.reference, block.text)).toMatchObject({ entries: [[0, record]] });
});

it('diffs only touched blocks, writes an empty block tombstone after the index, and keeps v2 readable', () => {
  const value = ledger([movement(1), movement(2, '2026-02'), movement(3, '2026-03')]);
  const newId = ids();
  const { publish } = diffPersonalLedger(undefined, value, 4, newId);
  const writtenIndex = publish.find(({ objectId }) => objectId === personalLedgerObjectId)!;

  expect(writtenIndex.expectedRevision).toBe(4);
  expect(parseLedger(value)).toEqual(value);
  expect(() => parseLedger(JSON.parse(writtenIndex.text))).toThrow(LedgerUpgradeRequired);

  const previous = splitPersonalLedger(value, newId);
  const [jan, feb] = previous.index.blocks;
  const noteEdit = ledger([movement(1, '2026-01', 'Updated'), ...value.movements.slice(1)]);

  expect(diffPersonalLedger(previous, noteEdit, 5, newId).publish.map(({ objectId }) => objectId)).toEqual([
    jan.objectId,
    personalLedgerObjectId,
  ]);

  const move = ledger([movement(1, '2026-02'), ...value.movements.slice(1)]);

  expect(diffPersonalLedger(previous, move, 5, newId).publish.map(({ objectId, kind }) => [objectId, kind])).toEqual([
    [feb.objectId, undefined],
    [personalLedgerObjectId, undefined],
    [jan.objectId, 'tombstone'],
  ]);
});

it('stages fresh blocks before publishing when a large import touches many occupied months', () => {
  const records = Array.from({ length: 80 }, (_, n) => movement(n + 1, `${2020 + n}-01`));
  const newId = ids();
  const before = splitPersonalLedger(ledger(records), newId);
  const after = ledger(records.map(({ movement: { date } }, i) => movement(i + 1, date.slice(0, 7), 'Updated')));
  const plan = diffPersonalLedger(before, after, 2, newId);
  const oldIds = new Set(before.index.blocks.map(({ objectId }) => objectId));
  const staged = plan.stage.flat();
  const index = parsePersonalLedgerIndex(plan.publish[0].text);

  expect(plan.stage).toHaveLength(2);
  expect(staged.every(({ objectId, expectedRevision }) => !oldIds.has(objectId) && expectedRevision === 0)).toBe(true);
  expect(index.blocks.map(({ objectId }) => objectId)).toEqual(staged.map(({ objectId }) => objectId));
  expect(plan.publish).toHaveLength(1);
  expect(plan.retire.flat().every(({ objectId, kind }) => oldIds.has(objectId) && kind === 'tombstone')).toBe(true);
});

it('rejects an oversized encrypted index before preparing any writes', () => {
  const history = [
    { requestId: id(2), digest: 'b'.repeat(64), results: Array.from({ length: 25_000 }, () => ({ accountId: cash })) },
  ];

  expect(() => diffPersonalLedger(undefined, { ...ledger([]), history }, 0, ids())).toThrow(LedgerStorageLimit);
});

it('excludes previously staged migration blocks from the retry quota check', async () => {
  const value = ledger(Array.from({ length: 80 }, (_, n) => movement(n + 1, `${1900 + n}-01`)));
  const first = diffPersonalLedger(undefined, value, 1, ids());
  const retry = diffPersonalLedger(undefined, value, 1, () => crypto.randomUUID());
  const committed = first.stage[0];
  const open = vi.fn(
    async (envelope: DataEnvelope) => committed.find(({ objectId }) => objectId === envelope.context.objectId)!.text,
  );
  const units = [
    { objectId: personalLedgerObjectId, revision: 1, generation: 1, envelope: null },
    ...committed.map(({ objectId }) => ({
      objectId,
      revision: 1,
      generation: 1,
      envelope: { context: { objectId } } as DataEnvelope,
    })),
  ];
  const reused = await reuseStagedPersonalLedgerBlocks(retry, units, undefined, open);

  expect(reused.stage.flat()).toHaveLength(first.stage[1].length);
  expect(personalLedgerWriteCapacity(reused).count).toBe(first.stage[1].length);
  expect(personalLedgerWriteCapacity(reused).bytes).toBeLessThan(personalLedgerWriteCapacity(retry).bytes);
  expect(parsePersonalLedgerIndex(reused.publish[0].text).blocks.slice(0, committed.length)).toMatchObject(
    committed.map(({ objectId }) => ({ objectId, revision: 1 })),
  );
});

it('keeps import receipts and settlement outcomes off the index at the movement cap', () => {
  const movements = Array.from({ length: maxLedgerMovements }, (_, n) => ({
    ...movement(n + 1),
    category: `Synthetic category ${n}`,
  }));
  const digest = 'a'.repeat(64);
  const imports: Ledger['imports'] = Array.from({ length: maxLedgerMovements / 2000 }, (_, i) => ({
    id: id(51_000 + i),
    digest,
    finalPlanDigest: digest,
    rowOutcomes: movements.slice(i * 2000, (i + 1) * 2000).map(({ id: movementId }, row) => ({
      sourceIdentity: { kind: 'batch', digest, position: { group: 1, row: row + 1 } },
      outcome: 'post',
      movementId,
    })),
  }));

  imports.push({
    id: id(52_000),
    digest,
    rowOutcomes: [{ sourceIdentity: { kind: 'batch', digest, position: { group: 1, row: 1 } }, outcome: 'settled' }],
  });
  const before: Ledger = {
    ...ledger(movements),
    version: 4,
    ownerRfc: 'XAXX010101000',
    pendingCfdi: [
      {
        uuid: id(53_000),
        accountId: cash,
        kind: 'expense',
        date: '2026-01-01',
        currency: 'MXN',
        amountMinor: '100',
        note: 'Synthetic invoice',
        category: null,
        source: { format: 'cfdi' },
        payments: [{ uuid: id(53_001), row: 1, date: '2026-01-02', amountMinor: '100', movementId: id(1) }],
      },
    ],
    imports,
  };
  const { index, blocks } = splitPersonalLedger(before, ids());

  expect(JSON.stringify(imports).length).toBeGreaterThan(maxVaultPlaintextBytes);
  expect(JSON.stringify(index).length).toBeLessThan(100_000);
  expect(index).not.toHaveProperty('imports');
  expect(index).not.toHaveProperty('totals');
  expect(joinPersonalLedger(index, blocks)).toEqual(before);
});

it('records Household withdrawals and contributions as signed transfers and excludes voided movements', () => {
  const expense = movement(1);
  const withdrawal: Ledger['movements'][number] = {
    ...movement(2),
    householdLink: { kind: 'withdrawal' },
    movement: { ...expense.movement, kind: 'income', amountMinor: '70' },
  };
  const contribution: Ledger['movements'][number] = {
    ...movement(3),
    householdLink: { kind: 'contribution', tenantId: id(13), scopeId: id(14), entryId: id(15) },
    movement: { ...expense.movement, amountMinor: '30' },
  };
  const { blocks } = splitPersonalLedger(
    ledger([expense, withdrawal, contribution, { ...movement(4), voided: true }]),
    ids(),
  );

  expect(blocks[0]).toMatchObject({
    totals: [
      ['2026-01', cash, 'Books', '0', '100', '0'],
      ['2026-01', cash, null, '0', '0', '40'],
    ],
  });
});
