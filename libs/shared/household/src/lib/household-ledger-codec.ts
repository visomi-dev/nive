import { ledgerBlockPadding, maxLedgerBlockBytes, padLedgerBlock, requireLedgerBlockRevision } from '@nive/finance';
import { maxVaultPlaintextBytes } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { householdLedgerObjectId } from './household-access';
import {
  assembledHouseholdLedgerSchema,
  householdBlockEntryLimit,
  householdContributionSchema,
  householdExpenseSchema,
  householdLedgerFields,
  householdLedgerSchema,
  householdMonthSchema,
  indexedHouseholdLedgerVersion,
  requireWritableHousehold,
  type HouseholdLedger,
} from './household-ledger';

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;
const indexLimit = maxVaultPlaintextBytes - 4;
const maxRevision = 2_147_483_647;
const monthPart = { month: householdMonthSchema, part: z.number().int().min(1).max(householdBlockEntryLimit) };
const blockReference = z.strictObject({
  objectId: z.uuid().refine((id) => id !== householdLedgerObjectId),
  ...monthPart,
  count: z.number().int().min(1).max(householdBlockEntryLimit),
  revision: z.number().int().min(1).max(maxRevision),
});
const indexSchema = householdLedgerFields
  .extend({
    version: z.literal(indexedHouseholdLedgerVersion),
    blocks: z.array(blockReference).max(householdBlockEntryLimit),
  })
  .refine(
    ({ blocks }) =>
      new Set(blocks.map(({ objectId }) => objectId)).size === blocks.length &&
      new Set(blocks.map(({ month, part }) => `${month}/${part}`)).size === blocks.length &&
      blocks.reduce((sum, { count }) => sum + count, 0) <= householdBlockEntryLimit,
  );

const entryPosition = z
  .number()
  .int()
  .min(0)
  .max(householdBlockEntryLimit - 1);
const blockSchema = z.strictObject({
  ...monthPart,
  expenses: z.array(z.tuple([entryPosition, householdExpenseSchema])).max(householdBlockEntryLimit),
  contributions: z.array(z.tuple([entryPosition, householdContributionSchema])).max(householdBlockEntryLimit),
});

export type HouseholdLedgerIndex = z.infer<typeof indexSchema>;
type Reference = z.infer<typeof blockReference>;
type Block = z.infer<typeof blockSchema>;
type Unit = { objectId: string; revision: number; text: string };
type ReadUnit = (objectId: string) => Promise<{ text: string | null; revision: number } | undefined>;

export function parseHouseholdRoot(text: string) {
  const value: unknown = JSON.parse(text);

  if (value && typeof value === 'object' && 'version' in value && value.version === indexedHouseholdLedgerVersion) {
    if (bytes(text) > indexLimit) {
      throw new Error('household_index_invalid');
    }

    return indexSchema.parse(value);
  }

  return householdLedgerSchema.parse(value);
}

function orderedEntries<T>(positioned: [number, T][]): T[] {
  positioned.sort(([left], [right]) => left - right);

  return positioned.map(([position, entry], index) => {
    if (position !== index) {
      throw new Error('household_block_invalid');
    }

    return entry;
  });
}

function readHouseholdBlock(reference: Reference, unit: Unit | undefined): Block {
  const text = requireLedgerBlockRevision(reference.revision, unit);
  const size = bytes(text);

  if (size % ledgerBlockPadding !== 0 || size > maxLedgerBlockBytes) {
    throw new Error('household_block_invalid');
  }

  const block = blockSchema.parse(JSON.parse(text));
  const { month, part, count } = reference;

  if (
    block.month !== month ||
    block.part !== part ||
    block.expenses.length + block.contributions.length !== count ||
    [...block.expenses, ...block.contributions].some(([, { date }]) => date.slice(0, 7) !== month)
  ) {
    throw new Error('household_block_invalid');
  }

  return block;
}

export function joinHouseholdLedger(index: HouseholdLedgerIndex, units: readonly Unit[]): HouseholdLedger {
  const { blocks: references, ...fields } = indexSchema.parse(index);
  const byId = new Map(units.map((unit) => [unit.objectId, unit]));

  if (byId.size !== units.length || units.length !== references.length) {
    throw new Error('household_block_invalid');
  }

  const blocks = references.map((reference) => readHouseholdBlock(reference, byId.get(reference.objectId)));

  return assembledHouseholdLedgerSchema.parse({
    ...fields,
    expenses: orderedEntries(blocks.flatMap(({ expenses }) => expenses)),
    contributions: orderedEntries(blocks.flatMap(({ contributions }) => contributions)),
  });
}

export async function readHouseholdLedger(text: string, read: ReadUnit): Promise<HouseholdLedger> {
  const root = parseHouseholdRoot(text);

  if (!('blocks' in root)) {
    return root;
  }

  const units: Unit[] = [];

  for (const { objectId, revision } of root.blocks) {
    const unit = await read(objectId);
    const content = requireLedgerBlockRevision(revision, unit);

    units.push({ objectId, revision, text: content });
  }

  return joinHouseholdLedger(root, units);
}

export function splitHouseholdLedger(input: HouseholdLedger, newId: () => string) {
  if (input.version !== indexedHouseholdLedgerVersion) {
    householdLedgerSchema.parse(input);
  }

  const { expenses, contributions, ...fields } = assembledHouseholdLedgerSchema.parse({
    ...input,
    version: indexedHouseholdLedgerVersion,
  });
  const months = new Map<string, Pick<Block, 'expenses' | 'contributions'>>();
  const monthEntries = (date: string) => {
    const month = date.slice(0, 7);
    const group = months.get(month) ?? { expenses: [], contributions: [] };

    months.set(month, group);

    return group;
  };

  for (const [position, entry] of expenses.entries()) {
    monthEntries(entry.date).expenses.push([position, entry]);
  }

  for (const [position, entry] of contributions.entries()) {
    monthEntries(entry.date).contributions.push([position, entry]);
  }

  const units: Unit[] = [];
  const blocks: Reference[] = [];

  for (const month of [...months.keys()].sort()) {
    const entries = months.get(month)!;
    const empty = (part: number): Block => ({ month, part, expenses: [], contributions: [] });
    let block = empty(1);
    let size = bytes(JSON.stringify(block));
    const finish = () => {
      const objectId = newId();
      const count = block.expenses.length + block.contributions.length;

      blocks.push({ objectId, month, part: block.part, count, revision: 1 });
      units.push({ objectId, revision: 1, text: padLedgerBlock(JSON.stringify(block), size) });
      block = empty(block.part + 1);
      size = bytes(JSON.stringify(block));
    };

    const append = <K extends 'expenses' | 'contributions'>(key: K, entry: Block[K][number]) => {
      const entryBytes = bytes(JSON.stringify(entry));

      if (size + entryBytes + Number(block[key].length > 0) > maxLedgerBlockBytes) {
        finish();
      }

      size += entryBytes + Number(block[key].length > 0);
      (block[key] as Block[K][number][]).push(entry);
    };

    entries.expenses.forEach((entry) => append('expenses', entry));
    entries.contributions.forEach((entry) => append('contributions', entry));
    finish();
  }

  const index = indexSchema.parse({ ...fields, blocks });

  if (bytes(JSON.stringify(index)) > indexLimit) {
    throw new Error('household_index_invalid');
  }

  return { index, units };
}

/** Check the format and capacity while leaving the original write bytes intact. */
export function requireLegacyHouseholdText(text: string): void {
  const value: unknown = JSON.parse(text);

  requireWritableHousehold(value);
  householdLedgerSchema.parse(value);
}
