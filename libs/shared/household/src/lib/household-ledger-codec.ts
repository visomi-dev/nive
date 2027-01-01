import {
  LedgerUpgradeRequired,
  ledgerBlockPadding,
  maxLedgerBlockBytes,
  padLedgerBlock,
  requireLedgerBlockRevision,
} from '@nive/finance';
import { maxVaultPlaintextBytes } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { householdLedgerObjectId } from './household-access';
import { householdTransferSchema } from './household-accounts';
import { householdBlockEntryLimit } from './household-capacity';
import {
  assembledHouseholdLedgerSchema,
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

export const householdMerchantVersion = 4;

const indexSchema = householdLedgerFields
  .extend({
    version: z.literal([indexedHouseholdLedgerVersion, householdMerchantVersion]),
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
  transfers: z
    .array(z.tuple([entryPosition, householdTransferSchema]))
    .min(1)
    .max(householdBlockEntryLimit)
    .optional(),
});

export type HouseholdLedgerIndex = z.infer<typeof indexSchema>;
type Reference = z.infer<typeof blockReference>;
type Block = z.infer<typeof blockSchema>;
type Unit = { objectId: string; revision: number; text: string };
export type HouseholdLedgerLayout = { index: HouseholdLedgerIndex; units: Unit[] };
type ReadUnit = (objectId: string) => Promise<{ text: string | null; revision: number } | undefined>;

function householdStoredVersion(ledger: Pick<HouseholdLedger, 'merchants'>, version: 2 | 3): 2 | 3 | 4 {
  return ledger.merchants?.length ? householdMerchantVersion : version;
}

function requireHouseholdVersion(ledger: Pick<HouseholdLedger, 'merchants'>, stored: unknown, version: 2 | 3) {
  if (householdStoredVersion(ledger, version) !== stored) {
    throw new Error('household_index_invalid');
  }
}

export function parseHouseholdRoot(text: string) {
  const value: unknown = JSON.parse(text);

  if (!value || typeof value !== 'object' || !('version' in value)) {
    return householdLedgerSchema.parse(value);
  }

  const { version } = value;

  if (typeof version === 'number' && Number.isInteger(version) && version > householdMerchantVersion) {
    throw new LedgerUpgradeRequired();
  }

  if (version === indexedHouseholdLedgerVersion || (version === householdMerchantVersion && 'blocks' in value)) {
    if (bytes(text) > indexLimit) {
      throw new Error('household_index_invalid');
    }

    const index = indexSchema.parse(value);

    requireHouseholdVersion(index, version, indexedHouseholdLedgerVersion);

    return index;
  }

  const ledger = householdLedgerSchema.parse(version === householdMerchantVersion ? { ...value, version: 2 } : value);

  requireHouseholdVersion(ledger, version, 2);

  return ledger;
}

/** Encode the flat format while retaining the established bytes for ordinary ledgers. */
export function householdLedgerText(ledger: HouseholdLedger): string {
  return JSON.stringify(ledger.merchants?.length ? { ...ledger, version: householdMerchantVersion } : ledger);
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
    block.expenses.length + block.contributions.length + (block.transfers?.length ?? 0) !== count ||
    [...block.expenses, ...block.contributions, ...(block.transfers ?? [])].some(
      ([, { date }]) => date.slice(0, 7) !== month,
    )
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

  const transfers = orderedEntries(blocks.flatMap((block) => block.transfers ?? []));

  return assembledHouseholdLedgerSchema.parse({
    ...fields,
    version: indexedHouseholdLedgerVersion,
    ...(transfers.length && { transfers }),
    expenses: orderedEntries(blocks.flatMap(({ expenses }) => expenses)),
    contributions: orderedEntries(blocks.flatMap(({ contributions }) => contributions)),
  });
}

export async function readHouseholdLayout(
  text: string,
  read: ReadUnit,
): Promise<{ ledger: HouseholdLedger; layout?: HouseholdLedgerLayout }> {
  const root = parseHouseholdRoot(text);

  if (!('blocks' in root)) {
    return { ledger: root };
  }

  const units: Unit[] = [];

  for (const { objectId, revision } of root.blocks) {
    const unit = await read(objectId);
    const content = requireLedgerBlockRevision(revision, unit);

    units.push({ objectId, revision, text: content });
  }

  return { ledger: joinHouseholdLedger(root, units), layout: { index: root, units } };
}

export async function readHouseholdLedger(text: string, read: ReadUnit): Promise<HouseholdLedger> {
  const { ledger } = await readHouseholdLayout(text, read);

  return ledger;
}

export function householdIndexText(index: HouseholdLedgerIndex): string {
  const text = JSON.stringify(indexSchema.parse(index));

  if (bytes(text) > indexLimit) {
    throw new HouseholdStorageLimit();
  }

  return text;
}

export class HouseholdStorageLimit extends Error {
  constructor() {
    super('household_storage_limit');
  }
}

function emptyBlock(month: string, part: number): Block {
  return { month, part, expenses: [], contributions: [] };
}

export function splitHouseholdLedger(
  input: HouseholdLedger,
  newId: () => string,
  previous?: HouseholdLedgerLayout,
): HouseholdLedgerLayout {
  if (input.version !== indexedHouseholdLedgerVersion) {
    householdLedgerSchema.parse(input);
  }

  const {
    expenses,
    contributions,
    transfers = [],
    ...fields
  } = assembledHouseholdLedgerSchema.parse({
    ...input,
    version: indexedHouseholdLedgerVersion,
  });

  type Entries = Required<Pick<Block, 'expenses' | 'contributions' | 'transfers'>>;
  type Month = {
    parts: Map<number, Entries>;
    prior: Map<number, { reference: Reference; unit: Unit }>;
    last: number;
  };
  const months = new Map<string, Month>();
  const oldParts = new Map<string, { month: string; part: number }>();
  const monthFor = (month: string) => {
    const group = months.get(month) ?? { parts: new Map(), prior: new Map(), last: 1 };

    months.set(month, group);

    return group;
  };
  const oldUnits = new Map(previous?.units.map((unit) => [unit.objectId, unit]));

  for (const reference of previous?.index.blocks ?? []) {
    const { month, part, objectId } = reference;
    const group = monthFor(month);
    const unit = oldUnits.get(objectId)!;
    const block = readHouseholdBlock(reference, unit);

    group.last = Math.max(part, group.last);
    group.prior.set(part, { reference, unit });

    for (const [, { id }] of [...block.expenses, ...block.contributions, ...(block.transfers ?? [])]) {
      oldParts.set(id, reference);
    }
  }

  const partFor = (id: string, date: string) => {
    const month = date.slice(0, 7);
    const group = monthFor(month);
    const prior = oldParts.get(id);
    const part = prior?.month === month ? prior.part : group.last;
    const entries = group.parts.get(part) ?? { expenses: [], contributions: [], transfers: [] };

    group.parts.set(part, entries);

    return entries;
  };

  for (const [position, entry] of expenses.entries()) {
    partFor(entry.id, entry.date).expenses.push([position, entry]);
  }

  for (const [position, entry] of contributions.entries()) {
    partFor(entry.id, entry.date).contributions.push([position, entry]);
  }

  for (const [position, entry] of transfers.entries()) {
    partFor(entry.id, entry.date).transfers.push([position, entry]);
  }

  const units: Unit[] = [];
  const blocks: Reference[] = [];

  for (const [month, group] of months) {
    const reserved = new Set(group.parts.keys());
    let freePart = group.last + 1;
    const overflowPart = () => {
      if (freePart > householdBlockEntryLimit) {
        freePart = 1;
      }

      while (reserved.has(freePart)) {
        freePart++;
      }

      reserved.add(freePart);

      return freePart++;
    };

    for (const [part, entries] of group.parts) {
      let block = emptyBlock(month, part);
      let size = bytes(JSON.stringify(block));
      const finish = () => {
        const prior = block.part === part ? group.prior.get(part) : undefined;
        const text = padLedgerBlock(JSON.stringify(block), size);

        if (prior?.unit.text === text) {
          blocks.push(prior.reference);
          units.push(prior.unit);

          return;
        }

        const objectId = prior?.reference.objectId ?? newId();
        const revision = (prior?.reference.revision ?? 0) + 1;
        const count = block.expenses.length + block.contributions.length + (block.transfers?.length ?? 0);

        blocks.push({ objectId, month, part: block.part, count, revision });
        units.push({ objectId, revision, text });
      };

      const append = <K extends keyof Entries>(key: K, entry: Entries[K][number]) => {
        const entryBytes = bytes(JSON.stringify(entry));

        const overhead = () => (block[key] ? Number(block[key].length > 0) : ',"transfers":[]'.length);

        if (size + entryBytes + overhead() > maxLedgerBlockBytes) {
          finish();
          block = emptyBlock(month, overflowPart());
          size = bytes(JSON.stringify(block));
        }

        size += entryBytes + overhead();

        const rows = (block[key] ??= []) as Entries[K][number][];

        rows.push(entry);
      };

      entries.expenses.forEach((entry) => append('expenses', entry));
      entries.contributions.forEach((entry) => append('contributions', entry));
      entries.transfers.forEach((entry) => append('transfers', entry));
      finish();
    }
  }

  blocks.sort((left, right) => left.month.localeCompare(right.month) || left.part - right.part);
  const index = indexSchema.parse({
    ...fields,
    version: householdStoredVersion(fields, indexedHouseholdLedgerVersion),
    blocks,
  });

  householdIndexText(index);

  return { index, units };
}

/** Check the format and capacity while leaving the original write bytes intact. */
export function requireLegacyHouseholdText(text: string): void {
  const value: unknown = JSON.parse(text);

  requireWritableHousehold(value);
  const root = parseHouseholdRoot(text);

  if ('blocks' in root) {
    throw new Error('household_read_only');
  }
}

export function requireLegacyHouseholdWriteText(text: string): void {
  if (bytes(text) > indexLimit) {
    throw new HouseholdStorageLimit();
  }

  requireLegacyHouseholdText(text);
}
