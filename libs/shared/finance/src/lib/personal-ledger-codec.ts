import { maxVaultPlaintextBytes } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { maxLedgerMovements, LedgerMovementLimit } from './ledger-capacity';
import {
  movementRecord,
  parseLedger,
  period,
  personalLedgerFields,
  personalLedgerObjectId,
  type Ledger,
} from './ledger';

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

const blockReference = z.strictObject({
  objectId: z.uuid().refine((id) => id !== personalLedgerObjectId),
  month: period,
  part: z.number().int().positive(),
  count: z.number().int().min(1).max(maxLedgerBlockMovements),
  revision: z.number().int().positive(),
});
const unsignedTotal = z.string().regex(/^\d+$/);
const signedTotal = z.string().regex(/^-?\d+$/);
// Month, account, category, income, expenses, and net transfers in minor units.
const totalsRow = z.tuple([period, z.uuid(), z.string().nullable(), unsignedTotal, unsignedTotal, signedTotal]);
export const indexedPersonalLedgerVersion = 5;

const indexSchema = personalLedgerFields.extend({
  version: z.literal(indexedPersonalLedgerVersion),
  blocks: z.array(blockReference).max(9999),
  totals: z.array(totalsRow),
});
const entrySchema = z.tuple([z.number().int().nonnegative(), movementRecord]);
const blockSchema = z.strictObject({ entries: z.array(entrySchema).min(1).max(maxLedgerBlockMovements) });

export type PersonalLedgerIndex = z.infer<typeof indexSchema>;
type BlockReference = z.infer<typeof blockReference>;
type Entry = z.infer<typeof entrySchema>;
export type PersonalLedgerBlock = { reference: BlockReference; entries: Entry[]; text: string };
export type PersonalLedgerLayout = { index: PersonalLedgerIndex; blocks: PersonalLedgerBlock[] };

export class LedgerStorageLimit extends Error {
  constructor(readonly unit: 'index' | 'movement') {
    super(unit === 'index' ? 'ledger_quota_exceeded' : 'ledger_block_limit');
  }
}

export function parsePersonalLedgerIndex(text: string): PersonalLedgerIndex | undefined {
  const value: unknown = JSON.parse(text);

  if (value && typeof value === 'object' && 'version' in value && value.version === indexedPersonalLedgerVersion) {
    return indexSchema.parse(value);
  }

  return undefined;
}

export function readPersonalLedgerBlock(reference: BlockReference, text: string): PersonalLedgerBlock {
  const { entries } = blockSchema.parse(JSON.parse(text));
  const bytes = encoder.encode(text).length;

  if (
    (bytes % ledgerBlockPadding !== 0 && bytes !== maxSingletonBytes) ||
    bytes > (entries.length === 1 ? maxSingletonBytes : maxLedgerBlockBytes) ||
    entries.length !== reference.count ||
    entries.some(([, { movement }]) => movement.date.slice(0, 7) !== reference.month)
  ) {
    throw new Error('ledger_block_invalid');
  }

  return { reference, entries, text };
}

export function joinPersonalLedger(index: PersonalLedgerIndex, blocks: readonly PersonalLedgerBlock[]): Ledger {
  const byId = new Map(blocks.map((block) => [block.reference.objectId, block]));
  const slots = new Set<string>();
  const entries: Entry[] = [];

  if (byId.size !== blocks.length || blocks.length !== index.blocks.length) {
    throw new Error('ledger_block_invalid');
  }

  for (const reference of index.blocks) {
    const block = byId.get(reference.objectId);
    const slot = JSON.stringify([reference.month, reference.part]);

    if (!block || JSON.stringify(block.reference) !== JSON.stringify(reference) || slots.has(slot)) {
      throw new Error('ledger_block_invalid');
    }

    slots.add(slot);
    entries.push(...block.entries);
  }

  entries.sort(([left], [right]) => left - right);

  if (entries.some(([position], i) => position !== i)) {
    throw new Error('ledger_block_invalid');
  }

  const { blocks: _blocks, totals: _totals, ...fields } = index;

  return parseLedger({ ...fields, version: 2, movements: entries.map(([, entry]) => entry) });
}

type EncodedEntry = { entry: Entry; text: string; bytes: number };
type Part = { previous?: PersonalLedgerBlock; part: number; entries: EncodedEntry[]; bytes: number };
const blockWrapperBytes = '{"entries":[]}'.length;

function add(part: Part, next: EncodedEntry): boolean {
  const bytes = part.bytes + next.bytes + Number(part.entries.length > 0);
  const limit = part.entries.length === 0 ? maxSingletonBytes : maxLedgerBlockBytes;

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

    entries.set(record.id, { entry, text, bytes: encoder.encode(text).length });
  }

  return entries;
}

function ledgerTotals(movements: Ledger['movements']): PersonalLedgerIndex['totals'] {
  type Totals = { income: bigint; expense: bigint; transfer: bigint };
  type Key = [string, string, string | null];
  const totals = new Map<string, { key: Key; amounts: Totals }>();

  for (const { movement, category, voided } of movements) {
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

function existingParts(blocks: readonly PersonalLedgerBlock[], remaining: Map<string, EncodedEntry>) {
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
  const months = existingParts(previous?.blocks ?? [], remaining);

  for (const entry of remaining.values()) {
    const month = entry.entry[1].movement.date.slice(0, 7);
    const parts = months.get(month) ?? [];
    const last = parts.at(-1);

    if (last && add(last, entry)) {
      continue;
    }

    const part: Part = { part: (last?.part ?? 0) + 1, entries: [], bytes: blockWrapperBytes };

    if (!add(part, entry)) {
      throw new LedgerStorageLimit('movement');
    }

    parts.push(part);
    months.set(month, parts);
  }

  return [...months]
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([month, parts]) =>
      parts.flatMap(({ previous: old, part, entries, bytes }): PersonalLedgerBlock[] => {
        if (!entries.length) {
          return [];
        }

        const json = `{"entries":[${entries.map(({ text }) => text).join(',')}]}`;
        const padded = Math.min(maxSingletonBytes, Math.ceil(bytes / ledgerBlockPadding) * ledgerBlockPadding);
        const text = json.padEnd(json.length + padded - bytes);

        if (old?.text === text) {
          return [old];
        }

        return [
          {
            reference: {
              objectId: old?.reference.objectId ?? newId(),
              month,
              part,
              count: entries.length,
              revision: (old?.reference.revision ?? 0) + 1,
            },
            entries: entries.map(({ entry }) => entry),
            text,
          },
        ];
      }),
    );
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

  const { movements, ...fields } = parseLedger(input);
  const blocks = partition({ ...fields, movements }, previous, newId);
  const index: PersonalLedgerIndex = {
    ...fields,
    version: indexedPersonalLedgerVersion,
    blocks: blocks.map(({ reference }) => reference),
    totals: ledgerTotals(movements),
  };

  personalLedgerIndexText(index);

  return { index, blocks };
}

export async function loadPersonalLedgerBlocks(
  index: PersonalLedgerIndex,
  read: (objectId: string) => Promise<{ text: string | null; revision: number }>,
): Promise<PersonalLedgerLayout> {
  const blocks: PersonalLedgerBlock[] = [];

  for (const reference of index.blocks) {
    const { text, revision } = await read(reference.objectId);

    if (text === null || revision !== reference.revision) {
      throw new Error('ledger_block_invalid');
    }

    blocks.push(readPersonalLedgerBlock(reference, text));
  }

  return { index, blocks };
}
