import { maxVaultPlaintextBytes } from '@visomi-stack/shared-db';

import {
  addAccount,
  emptyLedger,
  LedgerUpgradeRequired,
  parseLedger,
  personalLedgerObjectId,
  type Ledger,
} from './ledger';
import { LedgerMovementLimit, maxLedgerMovements } from './ledger-capacity';
import {
  joinPersonalLedger,
  ledgerBlockPadding,
  LedgerStorageLimit,
  loadPersonalLedgerBlocks,
  maxLedgerBlockBytes,
  parsePersonalLedgerIndex,
  readPersonalLedgerBlock,
  splitPersonalLedger,
} from './personal-ledger-codec';
import { diffPersonalLedger } from './personal-ledger-writes';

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

it('preserves movement order, Unicode, other ledger fields and totals through padded storage', async () => {
  const value = {
    ...ledger([movement(1, '2026-02'), movement(2, '2026-01', 'Café 🧾'), movement(3, '2026-02')]),
    imports: [{ id: id(4), digest: 'a'.repeat(64) }],
  };
  const { index, blocks } = splitPersonalLedger(value, ids());

  expect(index).toMatchObject({
    version: 5,
    totals: [
      ['2026-02', cash, 'Books', '0', '200', '0'],
      ['2026-01', cash, 'Books', '0', '100', '0'],
    ],
    imports: value.imports,
  });
  expect(index).not.toHaveProperty('movements');
  const stored = new Map(blocks.map(({ reference, text }) => [reference.objectId, { text, revision: 1 }]));
  const decoded = await loadPersonalLedgerBlocks(parsePersonalLedgerIndex(JSON.stringify(index))!, async (objectId) =>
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
  ).rejects.toThrow('ledger_block_invalid');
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
  expect(readPersonalLedgerBlock(block.reference, block.text).entries[0][1]).toEqual(record);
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
  const index = parsePersonalLedgerIndex(plan.publish[0].text)!;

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
