import { z } from 'zod';
import Dexie from 'dexie';
import {
  keyDomainId,
  localEncryptionLimit,
  membershipPinSchema,
  protocolIdSchema,
  dataEnvelopeSchema,
  vaultUnitId,
  VaultError,
  wrappedKeySchema,
  wrappingAad,
  wrappingContextSchema,
  type KeyDomain,
  type DataEnvelope,
  type WrappedKey,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import { deviceCustodyContext } from '../vault/device-custody';

import { storageError, type VaultDatabase, writeVault } from './database';
import { bindingPrefix, matchesWrapper, storedKeySchema, wrapperId } from './vault-key-row';

const retirementsSchema = z
  .array(
    z.strictObject({
      deviceId: protocolIdSchema,
      approvalEpoch: z.number().int().positive().optional(),
    }),
  )
  .max(64)
  .refine((value) => new Set(value.map(({ deviceId }) => deviceId)).size === value.length);
const pinReplacementSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('staged'),
    previous: wrappingContextSchema,
    previousSalt: wrappedKeySchema.shape.salt,
    recipient: wrappingContextSchema,
    recoveryDeviceId: protocolIdSchema,
    approvalEpoch: z.number().int().positive().optional(),
    retirements: retirementsSchema,
  }),
  z.strictObject({
    status: z.literal('committed'),
    recipient: wrappingContextSchema,
    retirements: retirementsSchema,
    pendingAccounted: z.literal(true).optional(),
    draft: z
      .strictObject({ deviceId: protocolIdSchema, digest: membershipPinSchema.shape.checkpoint.optional() })
      .optional(),
  }),
]);

type PinReplacement = z.infer<typeof pinReplacementSchema>;
type StagedPin = Extract<PinReplacement, { status: 'staged' }>;
type CommittedPin = Extract<PinReplacement, { status: 'committed' }>;
type Retirement = StagedPin['retirements'][number];
type RosterPosition = { epoch: number; devices: ReadonlySet<string>; enrolled: ReadonlySet<string> };
type StageOptions = {
  previous: WrappedKey;
  recipient: WrappingContext;
  recoveryDeviceId: string;
  expected: PinReplacement | undefined;
  custody: { wrapper: WrappedKey; identity: DataEnvelope };
  roster: RosterPosition;
  signal: AbortSignal;
};

// Metadata belongs in units because all rows in keys participate in wrapper discovery.
const replacementId = (ownerId: string, key: Omit<KeyDomain, 'generation'>) =>
  `pin-replacement:${keyDomainId(ownerId, { ...key, generation: 1 })}`;

function samePinRecipient(expected: WrappingContext, actual: WrappingContext): boolean {
  return (
    wrappingAad({ ...expected, key: { ...expected.key, generation: actual.key.generation } }) === wrappingAad(actual)
  );
}

export async function readPinReplacement(database: VaultDatabase, ownerId: string, key: Omit<KeyDomain, 'generation'>) {
  try {
    const id = replacementId(ownerId, key);
    const value = await database.table('units').get(id);

    if (value === undefined) {
      return;
    }

    const parsed = pinReplacementSchema.safeParse(value.replacement);

    if (!parsed.success || replacementId(parsed.data.recipient.ownerId, parsed.data.recipient.key) !== id) {
      throw new VaultError('corrupt');
    }

    return parsed.data;
  } catch (error) {
    throw storageError(error);
  }
}

/** The swap takes a write lock on the same store. Keep it out until the other operation commits. */
export async function withCurrentCustody<T>(database: VaultDatabase, binding: WrappingContext, work: () => Promise<T>) {
  try {
    const result = await database.transaction('r', database.keys, async () => {
      const id = keyDomainId(binding.ownerId, binding.key);
      const row = await database.keys.get(id);

      if (row?.envelope.context.deviceId !== binding.deviceId) {
        throw new VaultError('stale-operation');
      }

      // A timeout could release the lock before the replica transaction finishes.
      return Dexie.waitFor(Dexie.ignoreTransaction(work), Infinity);
    });

    return result;
  } catch (error) {
    throw storageError(error);
  }
}

export async function stagePinReplacement(
  database: VaultDatabase,
  { previous, recipient, recoveryDeviceId, expected, custody, roster, signal }: StageOptions,
): Promise<StagedPin> {
  const { ownerId, key } = previous.context;
  const prefix = bindingPrefix(ownerId, key);
  const id = replacementId(ownerId, key);
  const replacement: StagedPin = {
    status: 'staged',
    previous: previous.context,
    previousSalt: previous.salt,
    recipient,
    recoveryDeviceId,
    retirements: carriedRetirements(expected, roster),
  };
  const custodyBinding = deviceCustodyContext(recipient);
  const custodyId = keyDomainId(ownerId, custodyBinding.key);
  const envelope = dataEnvelopeSchema.parse(custody.identity);
  const wrapper = wrappedKeySchema.parse(custody.wrapper);

  if (
    recipient.method !== 'pin-argon2id' ||
    recipient.deviceId === previous.context.deviceId ||
    recipient.origin !== previous.context.origin ||
    recipient.key.generation < key.generation ||
    bindingPrefix(recipient.ownerId, recipient.key) !== prefix ||
    key.domain === 'device-custody' ||
    recipient.deviceId === expected?.recipient.deviceId ||
    wrappingAad(wrapper.context) !== wrappingAad(custodyBinding) ||
    keyDomainId(ownerId, envelope.context.key) !== custodyId ||
    envelope.context.objectId !== recipient.deviceId ||
    envelope.context.revision !== 1
  ) {
    throw new VaultError('corrupt');
  }

  await writeVault(database, signal, async () => {
    await requirePinReplacement(database, ownerId, key, expected);

    const rows = await requireCurrentWrapper(database, previous);

    await retiredCustodyIds(database, rows, previous);

    const units = database.table('units');

    if (expected?.status === 'staged') {
      await deleteStagedCustody(database, expected);
    }

    await database.keys.add({ id: custodyId, envelope: wrapper, used: 1 });

    await database.units.add({ id: vaultUnitId(ownerId, envelope.context), envelope });

    await units.put({ id, replacement: pinReplacementSchema.parse(replacement) });
  });

  return replacement;
}

export async function markPinApproval(
  database: VaultDatabase,
  { stage, approvalEpoch, signal }: { stage: StagedPin; approvalEpoch: number; signal: AbortSignal },
): Promise<void> {
  const { ownerId, key } = stage.recipient;
  const id = replacementId(ownerId, key);

  await writeVault(database, signal, async () => {
    await requirePinReplacement(database, ownerId, key, stage);

    const replacement = pinReplacementSchema.parse({
      ...stage,
      approvalEpoch: Math.max(stage.approvalEpoch ?? 0, approvalEpoch),
    });

    await database.table('units').put({ id, replacement });
  });
}

async function requirePinReplacement(
  database: VaultDatabase,
  ownerId: string,
  key: Omit<KeyDomain, 'generation'>,
  expected: PinReplacement | undefined,
) {
  const current = await readPinReplacement(database, ownerId, key);
  const canonical = expected && pinReplacementSchema.parse(expected);

  if (JSON.stringify(current) !== JSON.stringify(canonical)) {
    throw new VaultError('revision-conflict');
  }
}

/** An approval that may have reached the server can only land at its signed epoch. */
function carriedRetirements(record: PinReplacement | undefined, roster: RosterPosition, oldDeviceId?: string) {
  const candidates = new Map(record?.retirements.map((entry) => [entry.deviceId, entry]));

  if (record?.status === 'staged' && oldDeviceId === undefined) {
    const { approvalEpoch, recipient } = record;

    if (approvalEpoch !== undefined || roster.devices.has(recipient.deviceId)) {
      candidates.set(recipient.deviceId, { deviceId: recipient.deviceId, approvalEpoch });
    }
  }

  const retained: Retirement[] = [];

  for (const entry of candidates.values()) {
    const { deviceId, approvalEpoch } = entry;

    if (deviceId === oldDeviceId) {
      continue;
    }

    if (roster.devices.has(deviceId)) {
      retained.push({ deviceId });
    } else if (approvalEpoch === undefined ? !roster.enrolled.has(deviceId) : approvalEpoch > roster.epoch) {
      retained.push(entry);
    }
  }

  if (oldDeviceId !== undefined) {
    retained.push({ deviceId: oldDeviceId });
  }

  if (retained.length > 64) {
    throw new VaultError('quota');
  }

  return retained;
}

export async function commitPinReplacement(
  database: VaultDatabase,
  {
    previous,
    recipient,
    wrappers,
    roster,
    signal,
    validatePending,
    draft,
  }: {
    previous: WrappedKey;
    recipient: WrappingContext;
    wrappers: readonly WrappedKey[];
    roster: RosterPosition;
    signal: AbortSignal;
    validatePending?: () => Promise<void>;
    draft?: CommittedPin['draft'];
  },
  removeKeys: (ids: string[]) => Promise<void>,
): Promise<CommittedPin> {
  const { ownerId, key } = previous.context;
  const id = replacementId(ownerId, key);
  const generations = new Set(wrappers.map(({ context }) => context.key.generation));

  if (
    recipient.key.generation < key.generation ||
    (draft !== undefined && draft.deviceId !== previous.context.deviceId) ||
    generations.size !== wrappers.length ||
    !generations.has(recipient.key.generation) ||
    wrappers.some(
      ({ context }) => context.key.generation > recipient.key.generation || !samePinRecipient(recipient, context),
    )
  ) {
    throw new VaultError('corrupt');
  }

  return writeVault(database, signal, async () => {
    const stage = await readPinReplacement(database, ownerId, key);

    if (
      stage?.status !== 'staged' ||
      stage.previousSalt !== previous.salt ||
      wrappingAad(stage.previous) !== wrappingAad(previous.context) ||
      !samePinRecipient(stage.recipient, recipient)
    ) {
      throw new VaultError('revision-conflict');
    }

    const rows = await requireCurrentWrapper(database, previous);
    const custody = deviceCustodyContext(recipient);
    const custodyKey = await database.keys.get(keyDomainId(ownerId, custody.key));

    if (!custodyKey || wrappingAad(custodyKey.envelope.context) !== wrappingAad(custody)) {
      throw new VaultError('revision-conflict');
    }

    const retired = await retiredCustodyIds(database, rows, previous);
    const replacement = pinReplacementSchema.parse({
      status: 'committed',
      recipient,
      retirements: carriedRetirements(stage, roster, previous.context.deviceId),
      draft,
    }) as CommittedPin;
    const used = new Map(rows.map((row) => [row.id, row]));
    const next = wrappers.map((envelope) => {
      const keyId = wrapperId(envelope);
      const old = used.get(keyId);
      const historical = envelope.context.key.generation < recipient.key.generation;
      const count = historical ? localEncryptionLimit : (old?.used ?? 0);

      return storedKeySchema.parse({ id: keyId, envelope, used: count, restored: old?.restored });
    });

    if (validatePending) {
      // Fenced replica writes acquire a read transaction on these keys before touching their database.
      await Dexie.waitFor(Dexie.ignoreTransaction(validatePending), Infinity);
    }

    await removeKeys([...used.keys(), ...retired]);

    await database.keys.bulkAdd(next);

    await database.table('units').put({ id, replacement });

    return replacement;
  });
}

export async function advancePinRetirements(
  database: VaultDatabase,
  { expected, finished, signal }: { expected: CommittedPin; finished: ReadonlySet<string>; signal: AbortSignal },
): Promise<CommittedPin> {
  const { ownerId, key } = expected.recipient;

  return writeVault(database, signal, async () => {
    await requirePinReplacement(database, ownerId, key, expected);

    const replacement: CommittedPin = {
      ...expected,
      pendingAccounted: true,
      retirements: expected.retirements.filter(({ deviceId }) => !finished.has(deviceId)),
    };

    await database.table('units').put({ id: replacementId(ownerId, key), replacement });

    return replacement;
  });
}

/** Run inside the workspace deletion transaction after its retired-binding guard. */
export async function deletePinReplacement(
  database: VaultDatabase,
  ownerId: string,
  key: Omit<KeyDomain, 'generation'>,
) {
  const current = await readPinReplacement(database, ownerId, key);

  if (current?.status === 'staged') {
    await deleteStagedCustody(database, current);
  }

  await database.units.delete(replacementId(ownerId, key));
}

async function deleteStagedCustody(database: VaultDatabase, stage: StagedPin) {
  const binding = deviceCustodyContext(stage.recipient);
  const id = keyDomainId(binding.ownerId, binding.key);

  await requireUnsharedCustody(database, new Set([id]));

  await database.units
    .filter(({ envelope }) => Boolean(envelope && keyDomainId(binding.ownerId, envelope.context.key) === id))
    .delete();

  await database.keys.delete(id);
}

async function requireCurrentWrapper(database: VaultDatabase, previous: WrappedKey) {
  const { ownerId, key } = previous.context;
  const rows = await database.keys.where(':id').startsWith(bindingPrefix(ownerId, key)).toArray();

  if (
    rows.some(({ envelope }) => envelope.context.key.generation > key.generation) ||
    rows.every((row) => !matchesWrapper(row, previous))
  ) {
    throw new VaultError('revision-conflict');
  }

  const parsed = rows.map((row) => storedKeySchema.parse(row));

  if (parsed.some((row) => row.id !== wrapperId(row.envelope) || row.envelope.context.ownerId !== ownerId)) {
    throw new VaultError('corrupt');
  }

  return parsed;
}

async function retiredCustodyIds(
  database: VaultDatabase,
  rows: Awaited<ReturnType<typeof requireCurrentWrapper>>,
  previous: WrappedKey,
) {
  const { ownerId, key } = previous.context;
  const prefix = bindingPrefix(ownerId, key);
  const retired = new Set(rows.map(({ envelope }) => keyDomainId(ownerId, deviceCustodyContext(envelope.context).key)));

  await requireUnsharedCustody(database, retired, prefix);

  return retired;
}

async function requireUnsharedCustody(database: VaultDatabase, ids: ReadonlySet<string>, allowedPrefix?: string) {
  const shared = await database.keys
    .filter(({ id, envelope: { context } }) => {
      if (allowedPrefix && id.startsWith(allowedPrefix)) {
        return false;
      }

      if (context.key.domain === 'device-custody' || context.method === 'recovery-key') {
        return false;
      }

      return ids.has(keyDomainId(context.ownerId, deviceCustodyContext(context).key));
    })
    .first();

  if (shared) {
    throw new VaultError('revision-conflict');
  }
}
