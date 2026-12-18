import {
  dataEnvelopeSchema,
  keyDomainId,
  membershipPinSchema,
  syncHeadSchema,
  syncStateUnitSchema,
  wrappedKeySchema,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { z } from 'zod';

import { deviceCustodyContext } from '../vault/device-custody';

import { openDatabase, ReplicaDatabase, VaultDatabase } from './database';
import { outboxSchema } from './replica-outbox';
import { storedKeySchema } from './vault-key-row';

const methods = z.strictObject({ pin: wrappedKeySchema, passkey: wrappedKeySchema });
const unit = z.union([
  z.strictObject({ id: z.string(), envelope: dataEnvelopeSchema }),
  methods.extend({ id: z.string(), custody: methods.optional() }),
]);
const nonceSchema = z.uuid();
const replicaStores = ['pins', 'units', 'outbox'] as const;
const replicaSnapshot = z.strictObject({
  pins: z.array(
    z.tuple([
      z.string(),
      z.union([
        syncHeadSchema.safeExtend({ generation: z.number().int().positive(), epoch: z.number().int().positive() }),
        membershipPinSchema,
      ]),
    ]),
  ),
  units: z.array(
    z.tuple([z.string(), z.union([dataEnvelopeSchema, syncStateUnitSchema.extend({ envelope: z.null() })])]),
  ),
  outbox: z.array(z.tuple([z.string(), z.union([dataEnvelopeSchema, outboxSchema])])),
});
const unchanged = (current: unknown, before: unknown) => JSON.stringify(current) === JSON.stringify(before);

export const custodySnapshot = z.strictObject({
  keys: z.array(storedKeySchema),
  units: z.array(unit),
  replica: replicaSnapshot.nullable().default(null),
});

type Snapshot = z.infer<typeof custodySnapshot>;

export const custodyReady = z.strictObject({ action: z.literal('ready'), nonce: nonceSchema });
export const custodyRequest = z.strictObject({ action: z.literal('read'), nonce: nonceSchema, owner: z.uuid() });
export const custodyReply = z.strictObject({
  action: z.literal('snapshot'),
  nonce: nonceSchema,
  snapshot: custodySnapshot.nullable(),
});
export const custodyVerified = z.strictObject({
  action: z.literal('verified'),
  nonce: nonceSchema,
  id: z.string().max(1024),
});
export const custodyComplete = z.strictObject({ action: z.literal('complete'), nonce: nonceSchema });

const replyLimit = 8 * 1024 * 1024;

export function encodeCustodyReply(snapshot: Snapshot | null, nonce: string): string | undefined {
  const payload = JSON.stringify({ action: 'snapshot', nonce, snapshot });

  return payload.length <= replyLimit && new TextEncoder().encode(payload).byteLength <= replyLimit
    ? payload
    : undefined;
}

export function parseCustodyReply(payload: string, nonce: string): Snapshot | null {
  if (payload.length > replyLimit || new TextEncoder().encode(payload).byteLength > replyLimit) {
    return null;
  }

  try {
    const parsed = custodyReply.safeParse(JSON.parse(payload));

    return parsed.success && parsed.data.nonce === nonce ? parsed.data.snapshot : null;
  } catch {
    return null;
  }
}

function portableCustody(snapshot: Snapshot, owner: string): Snapshot {
  const keys = new Set<string>();
  const pinAlternates = new Set(snapshot.units.map(({ id }) => id));

  for (const {
    id,
    envelope: { context },
  } of snapshot.keys) {
    if (context.method === 'pin-argon2id' || pinAlternates.has(`local-pin:${id}`)) {
      keys.add(id);
      keys.add(keyDomainId(owner, deviceCustodyContext(context).key));
    }
  }

  return {
    ...snapshot,
    keys: snapshot.keys.filter(({ id }) => keys.has(id)),
    units: snapshot.units.filter(
      ({ id }) =>
        !id.startsWith('local-passkey:') && (!id.startsWith('local-pin:') || keys.has(id.slice('local-pin:'.length))),
    ),
  };
}

function open(factory: IDBFactory, owner: string) {
  return openDatabase(new VaultDatabase(owner, factory), factory, ['keys', 'units'], 'id');
}

function owned(snapshot: Snapshot, owner: string, origin: string): boolean {
  const belongs = (context: WrappingContext) => context.ownerId === owner && context.origin === origin;

  return (
    snapshot.keys.every(
      ({ id, envelope: { context } }) => belongs(context) && id === keyDomainId(owner, context.key),
    ) &&
    snapshot.units.every((record) => {
      if ('envelope' in record) {
        return true;
      }

      const wrappers = [record.pin, record.passkey, ...(record.custody ? Object.values(record.custody) : [])];

      return wrappers.every(({ context }) => belongs(context));
    })
  );
}

export async function readCustody(factory: IDBFactory, owner: string, origin: string): Promise<Snapshot | null> {
  const db = await open(factory, owner);

  try {
    const snapshot = await db.transaction('r', db.keys, db.units, async () => {
      const [keys, units] = await Promise.all([db.keys.toArray(), db.units.toArray()]);

      return custodySnapshot.parse({ keys, units });
    });

    if (!snapshot.keys.length || !owned(snapshot, owner, origin)) {
      return null;
    }

    const portable = portableCustody(snapshot, owner);

    if (!portable.keys.length) {
      return null;
    }

    const replica = await readReplica(factory, owner).catch(() => null);

    return { ...portable, replica };
  } finally {
    db.close();
  }
}

async function readReplica(factory: IDBFactory, owner: string) {
  const db = await openDatabase(new ReplicaDatabase(owner, factory), factory, replicaStores, null);

  try {
    const entries = await db.transaction('r', replicaStores, () =>
      Promise.all(
        replicaStores.map(async (store) => {
          const table = db.table<unknown, string>(store);
          const [keys, values] = await Promise.all([table.toCollection().primaryKeys(), table.toArray()]);

          return keys.map((key, index) => [key, values[index]]);
        }),
      ),
    );
    const parsed = replicaSnapshot.safeParse({ pins: entries[0], units: entries[1], outbox: entries[2] });

    return parsed.success ? parsed.data : null;
  } finally {
    db.close();
  }
}

export async function copyCustody(
  factory: IDBFactory,
  owner: string,
  origin: string,
  snapshot: Snapshot,
  signal: AbortSignal,
): Promise<string[]> {
  if (!owned(snapshot, owner, origin)) {
    return [];
  }

  const replica = snapshot.replica;

  if (replica) {
    const db = await openDatabase(new ReplicaDatabase(owner, factory), factory, replicaStores, null);

    try {
      await db.transaction('rw', replicaStores, async () => {
        signal.throwIfAborted();
        const counts = await Promise.all(replicaStores.map((store) => db.table(store).count()));

        if (counts.some(Boolean)) {
          return;
        }

        for (const store of replicaStores) {
          const entries = replica[store];

          await db.table(store).bulkAdd(
            entries.map(([, value]) => value),
            entries.map(([key]) => key),
          );
        }

        signal.throwIfAborted();
      });
    } finally {
      db.close();
    }
  }

  const db = await open(factory, owner);
  const units = db.table<Snapshot['units'][number], string>('units');

  try {
    const verified = await db.transaction('rw', db.keys, units, async () => {
      signal.throwIfAborted();

      const [keyCount, unitCount] = await Promise.all([db.keys.count(), units.count()]);

      if (!keyCount && !unitCount) {
        await db.keys.bulkAdd(snapshot.keys);

        await units.bulkAdd(snapshot.units);
      }

      const committed = await db.keys.bulkGet(snapshot.keys.map(({ id }) => id));
      const pairs = new Set(
        snapshot.keys.filter((row, index) => unchanged(committed[index]?.envelope, row.envelope)).map(({ id }) => id),
      );

      signal.throwIfAborted();

      return snapshot.keys
        .filter(
          ({ id, envelope }) =>
            pairs.has(id) && pairs.has(keyDomainId(owner, deviceCustodyContext(envelope.context).key)),
        )
        .map(({ id }) => id);
    });

    return verified;
  } finally {
    db.close();
  }
}

export async function removeVerifiedCustody(
  factory: IDBFactory,
  owner: string,
  snapshot: Snapshot,
  id: string,
): Promise<boolean> {
  const wrapper = snapshot.keys.find((row) => row.id === id);

  if (!wrapper) {
    return false;
  }

  const deviceId = keyDomainId(owner, deviceCustodyContext(wrapper.envelope.context).key);
  const ids = [id, deviceId];
  const db = await open(factory, owner);
  const units = db.table<Snapshot['units'][number], string>('units');

  try {
    const complete = await db.transaction('rw', db.keys, units, async () => {
      const original = snapshot.keys.filter(({ id: keyId }) => ids.includes(keyId));
      const retained = await db.keys.bulkGet(original.map(({ id: keyId }) => keyId));

      if (original.length !== ids.length || original.some((row, index) => !unchanged(retained[index], row))) {
        return false;
      }

      await db.keys.bulkDelete(ids);

      const alternates = [`local-passkey:${id}`, `local-pin:${id}`];

      for (const record of snapshot.units.filter((row) => alternates.includes(row.id))) {
        const current = await units.get(record.id);

        if (unchanged(current, record)) {
          await units.delete(record.id);
        }
      }

      const remaining = await db.keys.count();

      return remaining === 0;
    });

    return complete;
  } finally {
    db.close();
  }
}
