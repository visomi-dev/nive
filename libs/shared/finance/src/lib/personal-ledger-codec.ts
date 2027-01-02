import { maxVaultPlaintextBytes } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { maxLedgerMovements, LedgerMovementLimit } from './ledger-capacity';
import {
  importReceipt,
  LedgerUpgradeRequired,
  movementRecord,
  parseLedger,
  period,
  personalLedgerFields,
  personalLedgerObjectId,
  personalMerchantVersion,
  type Ledger,
} from './ledger';
import { hasPersonalMerchantData } from './personal-merchant-fields';

export const ledgerBlockPadding = 16 * 1024;
// The vault adds a 4-byte length prefix and rounds to a power of two. A full index
// and two regular blocks seal to at most 1 MiB + 2 × 128 KiB, or ~1.75 MB in base64.
export const maxLedgerBlockBytes = 112 * 1024;
export const maxLedgerBlockMovements = 2000;
const maxIndexBytes = maxVaultPlaintextBytes - 4;
// A legacy movement can carry almost a full vault object's revision history.
// At the last padding boundary its four-byte vault prefix completes the 1 MiB frame.
const maxSingletonBytes = maxIndexBytes;
const encoder = new TextEncoder();

const referenceFields = {
  objectId: z.uuid().refine((id) => id !== personalLedgerObjectId),
  part: z.number().int().positive(),
  count: z.number().int().min(1).max(maxLedgerBlockMovements),
  revision: z.number().int().positive(),
};
const movementReference = z.strictObject({ ...referenceFields, kind: z.literal('movements'), month: period });
const receiptReference = z.strictObject({ ...referenceFields, kind: z.literal('receipts') });
const blockReference = z.discriminatedUnion('kind', [movementReference, receiptReference]);
const unsignedTotal = z.string().regex(/^\d+$/);
const signedTotal = z.string().regex(/^-?\d+$/);
// Month, account, category, income, expenses, and net transfers in minor units.
const totalsRow = z.tuple([period, z.uuid(), z.string().nullable(), unsignedTotal, unsignedTotal, signedTotal]);

export const indexedPersonalLedgerVersion = 5;

const indexSchema = personalLedgerFields.extend({
  version: z.literal([indexedPersonalLedgerVersion, personalMerchantVersion]),
  blocks: z.array(blockReference).max(9999),
});
const entrySchema = z.tuple([z.number().int().nonnegative(), movementRecord]);
const blockSchema = z.strictObject({
  entries: z.array(entrySchema).min(1).max(maxLedgerBlockMovements),
  totals: z.array(totalsRow),
});
const receiptBlock = z.strictObject({ receipts: z.array(importReceipt).min(1).max(1000) });

export type PersonalLedgerIndex = z.infer<typeof indexSchema>;
type BlockReference = z.infer<typeof blockReference>;
type Entry = z.infer<typeof entrySchema>;
type MovementBlock = { reference: z.infer<typeof movementReference>; text: string } & z.infer<typeof blockSchema>;
type ReceiptBlock = { reference: z.infer<typeof receiptReference>; text: string } & z.infer<typeof receiptBlock>;
export type PersonalLedgerBlock = MovementBlock | ReceiptBlock;
export type PersonalLedgerLayout = { index: PersonalLedgerIndex; blocks: PersonalLedgerBlock[] };

export class LedgerBlockRevisionConflict extends Error {
  override message = 'ledger_block_revision_conflict';
}

export class LedgerStorageLimit extends Error {
  constructor(readonly unit: 'index' | 'movement') {
    super(unit === 'index' ? 'ledger_quota_exceeded' : 'ledger_block_limit');
  }
}

export function parsePersonalLedgerIndex(text: string): PersonalLedgerIndex {
  const value: unknown = JSON.parse(text);

  if (
    value &&
    typeof value === 'object' &&
    'version' in value &&
    Number.isInteger(value.version) &&
    value.version !== indexedPersonalLedgerVersion &&
    value.version !== personalMerchantVersion
  ) {
    throw new LedgerUpgradeRequired();
  }

  return indexSchema.parse(value);
}

export function readPersonalLedgerBlock(reference: BlockReference, text: string): PersonalLedgerBlock {
  const bytes = encoder.encode(text).length;

  if (
    (bytes % ledgerBlockPadding !== 0 && bytes !== maxSingletonBytes) ||
    bytes > (reference.count === 1 ? maxSingletonBytes : maxLedgerBlockBytes)
  ) {
    throw new Error('ledger_block_invalid');
  }

  if (reference.kind === 'receipts') {
    const { receipts } = receiptBlock.parse(JSON.parse(text));

    if (receipts.length !== reference.count) {
      throw new Error('ledger_block_invalid');
    }

    return { reference, receipts, text };
  }

  const { entries, totals } = blockSchema.parse(JSON.parse(text));

  if (
    entries.length !== reference.count ||
    entries.some(([, { movement }]) => movement.date.slice(0, 7) !== reference.month) ||
    JSON.stringify(totals) !== JSON.stringify(ledgerTotals(entries.map(([, entry]) => entry)))
  ) {
    throw new Error('ledger_block_invalid');
  }

  return { reference, entries, totals, text };
}

export function joinPersonalLedger(index: PersonalLedgerIndex, blocks: readonly PersonalLedgerBlock[]): Ledger {
  const byId = new Map(blocks.map((block) => [block.reference.objectId, block]));
  const slots = new Set<string>();
  const entries: Entry[] = [];
  const receiptPages: ReceiptBlock[] = [];

  if (byId.size !== blocks.length || blocks.length !== index.blocks.length) {
    throw new Error('ledger_block_invalid');
  }

  for (const reference of index.blocks) {
    const block = byId.get(reference.objectId);
    const slot = JSON.stringify([reference.kind === 'movements' ? reference.month : null, reference.part]);

    if (
      !block ||
      JSON.stringify(blockReference.parse(block.reference)) !== JSON.stringify(blockReference.parse(reference)) ||
      slots.has(slot)
    ) {
      throw new Error('ledger_block_invalid');
    }

    slots.add(slot);

    if ('entries' in block) {
      entries.push(...block.entries);
    } else {
      receiptPages.push(block);
    }
  }

  entries.sort(([left], [right]) => left - right);

  if (entries.some(([position], i) => position !== i)) {
    throw new Error('ledger_block_invalid');
  }

  const { blocks: _blocks, ...fields } = index;
  const imports = receiptPages.sort((a, b) => a.reference.part - b.reference.part).flatMap(({ receipts }) => receipts);

  const ledger = parseLedger({ ...fields, version: 2, imports, movements: entries.map(([, entry]) => entry) });

  if (hasPersonalMerchantData(ledger) !== (index.version === personalMerchantVersion)) {
    throw new Error('ledger_block_invalid');
  }

  return ledger;
}

type EncodedEntry = { entry: Entry; text: string; bytes: number };
type Part = { previous?: MovementBlock; part: number; entries: EncodedEntry[]; bytes: number };
const blockWrapperBytes = '{"entries":[],"totals":[]}'.length;
const textBytes = (text: string) => encoder.encode(text).length;

function padBlock(json: string, bytes = textBytes(json)) {
  if (bytes > maxSingletonBytes) {
    throw new LedgerStorageLimit('movement');
  }

  return padLedgerBlock(json, bytes);
}

export function padLedgerBlock(json: string, bytes = textBytes(json)): string {
  const padded = Math.min(maxSingletonBytes, Math.ceil(bytes / ledgerBlockPadding) * ledgerBlockPadding);

  return json.padEnd(json.length + padded - bytes);
}

function add(part: Part, next: EncodedEntry): boolean {
  const bytes = part.bytes + next.bytes + Number(part.entries.length > 0);
  const limit = part.entries.length === 0 ? Infinity : maxLedgerBlockBytes;

  if (part.entries.length === maxLedgerBlockMovements || bytes > limit) {
    return false;
  }

  part.entries.push(next);
  part.bytes = bytes;

  return true;
}

function encodedEntries(movements: Ledger['movements']) {
  const entries = new Map<string, EncodedEntry>();

  for (const [position, record] of movements.entries()) {
    const entry: Entry = [position, record];
    const text = JSON.stringify(entry);

    if (entries.has(record.id)) {
      throw new Error('movement_conflict');
    }

    // A row contributes at most two totals. Budget the single-row totals and a comma per tuple.
    const totalsBytes = textBytes(JSON.stringify(ledgerTotals([record]))) - 2;

    entries.set(record.id, { entry, text, bytes: textBytes(text) + totalsBytes + 2 });
  }

  return entries;
}

function ledgerTotals(movements: Ledger['movements']): z.infer<typeof totalsRow>[] {
  type Totals = { income: bigint; expense: bigint; transfer: bigint };
  type Key = [string, string, string | null];
  const totals = new Map<string, { key: Key; amounts: Totals }>();

  for (const { movement, category, voided, householdLink } of movements) {
    if (voided) {
      continue;
    }

    const month = movement.date.slice(0, 7);
    const amount = BigInt(movement.amountMinor);
    const addTotal = (account: string, label: string | null, field: keyof Totals, delta: bigint) => {
      const key: Key = [month, account, label];
      const id = JSON.stringify(key);
      const row = totals.get(id) ?? { key, amounts: { income: 0n, expense: 0n, transfer: 0n } };

      row.amounts[field] += delta;
      totals.set(id, row);
    };

    if (movement.kind === 'transfer') {
      addTotal(movement.accountId, null, 'transfer', -amount);
      addTotal(movement.destinationId, null, 'transfer', amount);
    } else if (householdLink?.kind === 'withdrawal' || householdLink?.kind === 'contribution') {
      addTotal(movement.accountId, null, 'transfer', movement.kind === 'income' ? amount : -amount);
    } else {
      addTotal(movement.accountId, category ?? null, movement.kind, amount);
    }
  }

  return [...totals.values()].map(({ key, amounts }) => [
    ...key,
    amounts.income.toString(),
    amounts.expense.toString(),
    amounts.transfer.toString(),
  ]);
}

function existingParts(blocks: readonly MovementBlock[], remaining: Map<string, EncodedEntry>) {
  const months = new Map<string, Part[]>();

  for (const block of blocks) {
    const { month, part } = block.reference;
    const parts = months.get(month) ?? [];
    const next: Part = { previous: block, part, entries: [], bytes: blockWrapperBytes };

    parts.push(next);
    months.set(month, parts);

    for (const [, { id }] of block.entries) {
      const record = remaining.get(id);

      if (record?.entry[1].movement.date.slice(0, 7) === month && add(next, record)) {
        remaining.delete(id);
      }
    }
  }

  return months;
}

function partition(ledger: Ledger, previous: PersonalLedgerLayout | undefined, newId: () => string) {
  const remaining = encodedEntries(ledger.movements);
  const months = existingParts(previous?.blocks.filter((block) => 'entries' in block) ?? [], remaining);

  for (const entry of remaining.values()) {
    const month = entry.entry[1].movement.date.slice(0, 7);
    const parts = months.get(month) ?? [];
    const last = parts.at(-1);

    if (last && add(last, entry)) {
      continue;
    }

    const part: Part = { part: (last?.part ?? 0) + 1, entries: [], bytes: blockWrapperBytes };

    add(part, entry);
    parts.push(part);
    months.set(month, parts);
  }

  return [...months]
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([month, parts]) =>
      parts.flatMap(({ previous: old, part, entries }): MovementBlock[] => {
        if (!entries.length) {
          return [];
        }

        const records = entries.map(({ entry }) => entry);
        const totals = ledgerTotals(records.map(([, record]) => record));
        const text = padBlock(
          `{"entries":[${entries.map((entry) => entry.text).join(',')}],"totals":${JSON.stringify(totals)}}`,
        );

        if (old?.text === text) {
          return [old];
        }

        return [
          {
            reference: {
              kind: 'movements',
              objectId: old?.reference.objectId ?? newId(),
              month,
              part,
              count: entries.length,
              revision: (old?.reference.revision ?? 0) + 1,
            },
            entries: records,
            totals,
            text,
          },
        ];
      }),
    );
}

function partitionReceipts(
  imports: Ledger['imports'],
  previous: PersonalLedgerLayout | undefined,
  newId: () => string,
) {
  const prior = new Map(
    previous?.blocks.filter((block) => 'receipts' in block).map((block) => [block.reference.part, block]),
  );
  const blocks: ReceiptBlock[] = [];
  let receipts: Ledger['imports'] = [];
  let bytes = '{"receipts":[]}'.length;

  const finishPage = () => {
    const part = blocks.length + 1;
    const old = prior.get(part);
    const text = padBlock(JSON.stringify({ receipts }));

    blocks.push(
      old?.text === text
        ? old
        : {
            reference: {
              kind: 'receipts',
              part,
              objectId: old?.reference.objectId ?? newId(),
              count: receipts.length,
              revision: (old?.reference.revision ?? 0) + 1,
            },
            receipts,
            text,
          },
    );
    receipts = [];
    bytes = '{"receipts":[]}'.length;
  };

  for (const receipt of imports) {
    const size = textBytes(JSON.stringify(receipt));

    if (receipts.length && bytes + size + 1 > maxLedgerBlockBytes) {
      finishPage();
    }

    bytes += size + Number(receipts.length > 0);
    receipts.push(receipt);
  }

  if (receipts.length) {
    finishPage();
  }

  return blocks;
}

export function personalLedgerIndexText(index: PersonalLedgerIndex): string {
  const text = JSON.stringify(index);

  if (encoder.encode(text).length > maxIndexBytes || index.blocks.length > 9999) {
    throw new LedgerStorageLimit('index');
  }

  return text;
}

export function splitPersonalLedger(
  input: Ledger,
  newId: () => string,
  previous?: PersonalLedgerLayout,
): PersonalLedgerLayout {
  if (input.movements.length > maxLedgerMovements) {
    throw new LedgerMovementLimit();
  }

  const parsed = parseLedger(input);
  const { movements: _movements, imports, ...fields } = parsed;
  const blocks = [...partition(parsed, previous, newId), ...partitionReceipts(imports, previous, newId)];
  const index: PersonalLedgerIndex = {
    ...fields,
    version: hasPersonalMerchantData(parsed) ? personalMerchantVersion : indexedPersonalLedgerVersion,
    blocks: blocks.map(({ reference }) => reference),
  };

  personalLedgerIndexText(index);

  return { index, blocks };
}

export async function loadPersonalLedgerBlocks(
  index: PersonalLedgerIndex,
  read: (objectId: string, revision: number) => Promise<{ text: string | null; revision: number }>,
): Promise<PersonalLedgerLayout> {
  const blocks: PersonalLedgerBlock[] = [];

  for (const reference of index.blocks) {
    const { text, revision } = await read(reference.objectId, reference.revision);

    blocks.push(readPersonalLedgerBlock(reference, requireLedgerBlockRevision(reference.revision, { text, revision })));
  }

  return { index, blocks };
}

export function requireLedgerBlockRevision(
  expectedRevision: number,
  unit: { text: string | null; revision: number } | undefined,
): string {
  if (unit?.text == null || unit.revision !== expectedRevision) {
    throw new LedgerBlockRevisionConflict();
  }

  return unit.text;
}
