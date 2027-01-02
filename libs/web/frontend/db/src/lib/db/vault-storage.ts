/* eslint-disable max-lines -- Vault keys, alternates, and replacement receipts share IndexedDB transactions. */
import { z } from 'zod';
import type { Table } from 'dexie';
import {
  dataEnvelopeSchema,
  wrappedKeySchema,
  wrappingAad,
  VaultError,
  keyDomainId,
  localEncryptionLimit,
  type EncryptionReservation,
  type KeyDomain,
  type DataEnvelope,
  type VaultStorage,
  type WrappedKey,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import { deviceCustodyContext } from '../vault/device-custody';
import { isLocalPasskeyOf, validatePair, type AlternatePair, type LocalPasskeyStorage } from '../vault/local-passkey';

import { VaultDatabase, isStorageQuota, openDatabase, storageError, writeVault } from './database';
import type { EncryptionUsage } from './replica-memory';
import {
  bindingPrefix,
  matchesWrapper,
  reconcileKey,
  reserveKey,
  storedKeySchema,
  type StoredKey,
  wrapperId,
} from './vault-key-row';
import {
  advancePinRetirements,
  commitPinReplacement,
  deletePinReplacement,
  markPinApproval,
  readPinReplacement,
  stagePinReplacement,
  withCurrentCustody,
} from './pin-replacement';

const storedUnitSchema = z.strictObject({ id: z.string(), envelope: dataEnvelopeSchema });
const methodsSchema = z.strictObject({ pin: wrappedKeySchema, passkey: wrappedKeySchema });
const localPasskeySchema = methodsSchema.extend({ id: z.string() });
const alternatePairSchema = localPasskeySchema.extend({ custody: methodsSchema });

type StoredUnit = z.infer<typeof storedUnitSchema>;
type LocalPasskey = z.infer<typeof localPasskeySchema>;
type StoredAlternate = LocalPasskey | z.infer<typeof alternatePairSchema>;

// Data units use JSON tuple IDs. The reserved ID keeps the v1 key catalog and its readers intact.
const localPasskeyId = (id: string) => `local-passkey:${id}`;
const localPinId = (id: string) => `local-pin:${id}`;
const alternateIds = (ids: string[]) => ids.flatMap((id) => [localPasskeyId(id), localPinId(id)]);

function wrapperOrder({ pin, passkey }: z.infer<typeof methodsSchema>, pinPrimary: boolean): AlternatePair['resource'] {
  return pinPrimary ? { primary: pin, alternate: passkey } : { primary: passkey, alternate: pin };
}

function storedPair(id: string, pair: AlternatePair) {
  const { resource, custody } = pair;
  const pinPrimary = resource.primary.context.method === 'pin-argon2id';

  const methods = ({ primary, alternate }: AlternatePair['resource']) =>
    pinPrimary ? { pin: primary, passkey: alternate } : { passkey: primary, pin: alternate };

  return alternatePairSchema.parse({ id, ...methods(resource), custody: methods(custody) });
}

/** Resolves only after transaction commit; request success alone is not durability. */
export class IndexedDbVaultStorage implements VaultStorage {
  readonly localPasskeys?: LocalPasskeyStorage;

  private constructor(
    private readonly database: VaultDatabase,
    enableLocalPasskeys: boolean,
  ) {
    if (enableLocalPasskeys) {
      this.localPasskeys = {
        getPair: (binding) => this.getAlternatePair(binding),
        addPair: (pair, signal) => this.addAlternatePair(pair, signal),
        get: (id) => this.getLocalPasskey(id),
        add: (pin, passkey, signal) => this.addLocalPasskey(pin, passkey, signal),
      };
    }
  }

  static async open(
    factory: IDBFactory | undefined,
    name: string,
    options?: { localPasskeys: true },
  ): Promise<IndexedDbVaultStorage> {
    if (!factory) {
      throw new VaultError('unavailable');
    }

    const database = await openDatabase(new VaultDatabase(name, factory), factory, ['keys', 'units'], 'id');

    return new IndexedDbVaultStorage(database, options?.localPasskeys === true);
  }

  async getKey(id: string): Promise<WrappedKey | undefined> {
    const value = await this.read<StoredKey>('keys', id);

    if (!value) {
      return undefined;
    }

    const result = storedKeySchema.safeParse(value);

    if (!result.success || result.data.id !== id) {
      throw new VaultError('corrupt');
    }

    return result.data.envelope;
  }

  pinReplacement(ownerId: string, key: Omit<KeyDomain, 'generation'>) {
    return readPinReplacement(this.database, ownerId, key);
  }

  withCurrentBinding<T>(binding: WrappingContext, work: () => Promise<T>): Promise<T> {
    return withCurrentCustody(this.database, binding, work);
  }

  stagePinReplacement(options: Parameters<typeof stagePinReplacement>[1]) {
    return stagePinReplacement(this.database, options);
  }

  markPinApproval(options: Parameters<typeof markPinApproval>[1]) {
    return markPinApproval(this.database, options);
  }

  commitPinReplacement(options: Parameters<typeof commitPinReplacement>[1]) {
    return commitPinReplacement(this.database, options, (ids) => this.removeKeys(ids));
  }

  advancePinRetirements(options: Parameters<typeof advancePinRetirements>[1]) {
    return advancePinRetirements(this.database, options);
  }

  /** Active binding selection cannot follow cloud metadata back to a locally retained historical wrapper. */
  async getCurrentKey(ownerId: string, key: KeyDomain): Promise<WrappedKey | undefined> {
    const prefix = keyDomainId(ownerId, { ...key, generation: 1 }).slice(0, -2);

    try {
      const value = await this.database.transaction('r', this.database.keys, async () => {
        const rows = await this.database.keys.where(':id').startsWith(prefix).toArray();
        let wrapped: WrappedKey | undefined;

        for (const row of rows) {
          if (typeof row.id !== 'string' || !row.id.startsWith(prefix)) {
            continue;
          }

          const parsed = storedKeySchema.safeParse(row);

          if (
            !parsed.success ||
            keyDomainId(parsed.data.envelope.context.ownerId, parsed.data.envelope.context.key) !== row.id ||
            parsed.data.envelope.context.key.generation > key.generation
          ) {
            throw new VaultError('corrupt');
          }

          if (parsed.data.envelope.context.key.generation === key.generation) {
            wrapped = parsed.data.envelope;
          }
        }

        return wrapped;
      });

      return value;
    } catch (error) {
      throw storageError(error);
    }
  }

  /** Local discovery only. The wrapper is authenticated on unlock; sync retains its independent generation pin. */
  async getLatestKey(ownerId: string, key: Omit<KeyDomain, 'generation'>): Promise<WrappedKey | undefined> {
    const prefix = bindingPrefix(ownerId, key);

    try {
      const result = await this.database.transaction('r', this.database.keys, async () => {
        const rows = await this.database.keys.where(':id').startsWith(prefix).toArray();
        let latest: WrappedKey | undefined;

        for (const row of rows) {
          const parsed = storedKeySchema.safeParse(row);

          if (
            !parsed.success ||
            keyDomainId(ownerId, parsed.data.envelope.context.key) !== row.id ||
            parsed.data.envelope.context.ownerId !== ownerId
          ) {
            throw new VaultError('corrupt');
          }

          if (!latest || parsed.data.envelope.context.key.generation > latest.context.key.generation) {
            latest = parsed.data.envelope;
          }
        }

        return latest;
      });

      return result;
    } catch (error) {
      throw storageError(error);
    }
  }

  /** Metadata discovery only; each returned wrapper must still authenticate before use. */
  async latestBindings(ownerId: string): Promise<WrappedKey['context'][]> {
    try {
      const bindings = await this.database.transaction('r', this.database.keys, async () => {
        const latest = new Map<string, WrappedKey>();

        const rows = await this.database.keys.toArray();

        for (const row of rows) {
          const parsed = storedKeySchema.safeParse(row);

          if (
            !parsed.success ||
            parsed.data.envelope.context.ownerId !== ownerId ||
            keyDomainId(ownerId, parsed.data.envelope.context.key) !== row.id
          ) {
            throw new VaultError('corrupt');
          }

          const envelope = parsed.data.envelope;
          const id = keyDomainId(ownerId, { ...envelope.context.key, generation: 1 });
          const previous = latest.get(id);

          if (!previous || previous.context.key.generation < envelope.context.key.generation) {
            latest.set(id, envelope);
          }
        }

        return [...latest.values()].map(({ context }) => context);
      });

      return bindings;
    } catch (error) {
      throw storageError(error);
    }
  }

  async putKey(id: string, envelope: WrappedKey, exhausted = false): Promise<void> {
    const result = wrappedKeySchema.safeParse(envelope);

    if (!result.success) {
      throw new VaultError('corrupt');
    }

    try {
      await this.database.transaction('rw', this.database.keys, this.database.units, async () => {
        const { ownerId, key, deviceId } = result.data.context;
        const replacement = await readPinReplacement(this.database, ownerId, key);

        if (replacement?.status === 'committed' && replacement.recipient.deviceId !== deviceId) {
          throw new VaultError('stale-operation');
        }

        const existing = await this.database.keys.get(id);

        if (existing) {
          throw new VaultError('revision-conflict');
        }

        await this.retireOlderAlternates(result.data.context);

        await this.database.keys.add({ id, envelope: result.data, used: exhausted ? localEncryptionLimit : 0 });
      });
    } catch (error) {
      throw storageError(error);
    }
  }

  async reserveEncryption(
    id: string,
    limit: number,
    writer?: EncryptionReservation,
    usage?: EncryptionUsage,
  ): Promise<void> {
    const reserve = (value: StoredKey | undefined, retain: boolean) => {
      // A restored wrapper carries a sentinel count. Only a reconciled vault writer can replace it.
      const reconciledWriter = writer && usage?.reconciled;
      const canRetain = value && (!value.restored || reconciledWriter);
      const retained =
        retain && canRetain ? reconcileKey(value, id, Math.max(writer?.minimum ?? 0, usage!.highWater)) : value;

      return reserveKey(retained, id, limit, writer);
    };
    const used = await (usage
      ? this.changeEncryption(id, usage, reserve)
      : this.change<StoredKey>('keys', id, (value) => reserve(value, false)).then((key) => key.used));

    writer?.reserved(used);
  }

  async reconcileEncryption(id: string, minimum: number, usage?: EncryptionUsage): Promise<number> {
    const reconcile = (value: StoredKey | undefined) =>
      reconcileKey(value, id, Math.max(minimum, usage?.highWater ?? 0));

    if (usage) {
      return this.changeEncryption(id, usage, reconcile, true);
    }

    const key = await this.change<StoredKey>('keys', id, reconcile);

    return key.used;
  }

  async getUnit(id: string): Promise<DataEnvelope | undefined> {
    const value = await this.read<StoredUnit>('units', id);

    if (!value) {
      return undefined;
    }

    const result = storedUnitSchema.safeParse(value);

    if (!result.success || result.data.id !== id) {
      throw new VaultError('corrupt');
    }

    return result.data.envelope;
  }

  async putUnit(
    id: string,
    expectedRevision: number,
    envelope: DataEnvelope,
    beforeCommit?: () => void,
  ): Promise<void> {
    const parsed = dataEnvelopeSchema.safeParse(envelope);

    if (
      !parsed.success ||
      !Number.isInteger(expectedRevision) ||
      expectedRevision < 0 ||
      parsed.data.context.revision !== expectedRevision + 1
    ) {
      throw new VaultError('corrupt');
    }

    await this.change<StoredUnit>('units', id, (current) => {
      beforeCommit?.();

      if (current && (!storedUnitSchema.safeParse(current).success || current.id !== id)) {
        throw new VaultError('corrupt');
      }

      if (
        (current?.envelope.context.revision ?? 0) !== expectedRevision ||
        (current && current.envelope.context.key.generation > parsed.data.context.key.generation)
      ) {
        throw new VaultError('revision-conflict');
      }

      return { id, envelope: parsed.data };
    });
  }

  /** Discard only a competing setup's exact wrapper, before it has encrypted any data. */
  async discardUnusedBinding(context: WrappedKey['context']): Promise<void> {
    const id = keyDomainId(context.ownerId, context.key);

    try {
      await this.database.transaction('rw', this.database.keys, this.database.units, async () => {
        const existing = await this.database.keys.get(id);
        const parsed = storedKeySchema.safeParse(existing);

        if (
          !parsed.success ||
          parsed.data.id !== id ||
          parsed.data.used !== 0 ||
          wrappingAad(parsed.data.envelope.context) !== wrappingAad(context)
        ) {
          throw new VaultError('revision-conflict');
        }

        await this.removeKeys([id]);
      });
    } catch (error) {
      throw storageError(error);
    }
  }

  async deleteKey(id: string): Promise<void> {
    try {
      await this.database.transaction('rw', this.database.keys, this.database.units, async () => {
        await this.removeKeys([id]);
      });
    } catch (error) {
      throw storageError(error);
    }
  }

  async deleteWorkspace(binding: WrappingContext, retiredBefore?: number): Promise<void> {
    const { ownerId, key } = binding;

    try {
      await this.database.transaction('rw', this.database.keys, this.database.units, async () => {
        const rows = await this.database.keys.where(':id').startsWith(bindingPrefix(ownerId, key)).toArray();

        if (
          retiredBefore !== undefined &&
          rows.some(
            ({ envelope: { context } }) =>
              context.deviceId !== binding.deviceId || context.key.generation >= retiredBefore,
          )
        ) {
          throw new VaultError('revision-conflict');
        }

        const ids = rows.flatMap(({ id, envelope }) => [
          id,
          keyDomainId(ownerId, deviceCustodyContext(envelope.context).key),
        ]);

        await deletePinReplacement(this.database, ownerId, key);

        await this.removeKeys(ids);
      });
    } catch (error) {
      throw storageError(error);
    }
  }

  async restore(
    key: { id: string; envelope: WrappedKey },
    units: readonly { id: string; envelope: DataEnvelope }[],
  ): Promise<void> {
    const parsedKey = storedKeySchema.safeParse({ ...key, used: localEncryptionLimit, restored: true });
    const parsedUnits = z.array(storedUnitSchema).max(100).safeParse(units);

    if (!parsedKey.success || !parsedUnits.success || new Set(units.map((unit) => unit.id)).size !== units.length) {
      throw new VaultError('corrupt');
    }

    try {
      await this.database.transaction('rw', this.database.keys, this.database.units, async () => {
        const existing = await this.database.keys.get(key.id);

        if (existing !== undefined) {
          throw new VaultError('revision-conflict');
        }

        for (const unit of parsedUnits.data) {
          const stored = await this.database.units.get(unit.id);

          if (stored !== undefined) {
            throw new VaultError('revision-conflict');
          }

          await this.database.units.put(unit);
        }

        await this.retireOlderAlternates(parsedKey.data.envelope.context);

        await this.database.keys.put(parsedKey.data);
      });
    } catch (error) {
      throw storageError(error);
    }
  }

  close(): void {
    this.database.close();
  }

  /** Install a new passkey while retaining the exact PIN and both nonce budgets. */
  async replaceLocalPasskey(previous: AlternatePair, next: AlternatePair, signal: AbortSignal): Promise<void> {
    const id = wrapperId(previous.resource.primary);
    const pinPrimary = previous.resource.primary.context.method === 'pin-argon2id';
    const alternateId = pinPrimary ? localPasskeyId(id) : localPinId(id);
    const before = storedPair(alternateId, previous);
    const after = storedPair(alternateId, next);

    if (
      !validatePair(previous) ||
      !validatePair(next) ||
      JSON.stringify(before.pin) !== JSON.stringify(after.pin) ||
      JSON.stringify(before.custody.pin) !== JSON.stringify(after.custody.pin)
    ) {
      throw new VaultError('corrupt');
    }

    await this.commitAlternate(signal, async (entries) => {
      const row = await entries.get(alternateId);
      const existing = alternatePairSchema.safeParse(row);
      const matches = await this.matchesCurrentPair(previous);

      if (!existing.success || JSON.stringify(existing.data) !== JSON.stringify(before) || !matches) {
        throw new VaultError('revision-conflict');
      }

      if (!pinPrimary) {
        for (const { primary } of [next.resource, next.custody]) {
          await this.database.keys.update(wrapperId(primary), { envelope: primary });
        }
      }

      await entries.put(after);
    });
  }

  private changeEncryption(
    id: string,
    usage: EncryptionUsage,
    update: (value: StoredKey | undefined, retain: boolean) => StoredKey,
    reconciliation = false,
  ): Promise<number> {
    return usage.serialize(async () => {
      try {
        const key = await this.change<StoredKey>('keys', id, (value) => update(value, usage.inMemory));

        usage.record(key.used, false, reconciliation);

        return key.used;
      } catch (error) {
        if (!isStorageQuota(error)) {
          throw error;
        }

        const value = await this.read<StoredKey>('keys', id);
        const key = update(value, true);

        usage.record(key.used, true, reconciliation);

        return key.used;
      }
    });
  }

  private async retireOlderAlternates({ ownerId, key }: WrappingContext): Promise<void> {
    if (key.generation <= 1) {
      return;
    }

    const prefix = bindingPrefix(ownerId, key);
    const older = await this.database.keys
      .where(':id')
      .startsWith(prefix)
      .filter(({ id }) => Number(id.slice(prefix.length, -1)) < key.generation)
      .primaryKeys();

    await this.database.units.bulkDelete(alternateIds(older));
  }

  private async removeKeys(ids: string[]): Promise<void> {
    await this.deleteKeyAlternates(ids);

    await this.database.keys.bulkDelete(ids);
  }

  private async deleteKeyAlternates(ids: string[]): Promise<void> {
    const linked = await this.database.units
      .where(':id')
      .startsWithAnyOf(['local-passkey:', 'local-pin:'])
      .filter((row) => {
        const pair = alternatePairSchema.safeParse(row);

        return pair.success && ids.includes(wrapperId(pair.data.custody.pin));
      })
      .primaryKeys();

    await this.database.units.bulkDelete([...linked, ...alternateIds(ids)]);
  }

  private async getLocalPasskey(id: string): Promise<WrappedKey | undefined> {
    const entries = this.database.table<LocalPasskey, string>('units');
    const alternateId = localPasskeyId(id);

    try {
      const found = await this.database.transaction('r', this.database.keys, entries, async () => {
        const [current, entry] = await Promise.all([this.database.keys.get(id), entries.get(alternateId)]);
        const alternate = localPasskeySchema.safeParse(entry);

        if (
          !alternate.success ||
          alternate.data.id !== alternateId ||
          wrapperId(alternate.data.pin) !== id ||
          !matchesWrapper(current, alternate.data.pin) ||
          !isLocalPasskeyOf(alternate.data.pin.context, alternate.data.passkey.context)
        ) {
          return undefined;
        }

        return alternate.data.passkey;
      });

      return found;
    } catch (error) {
      throw storageError(error);
    }
  }

  private async getAlternatePair(binding: WrappingContext): Promise<AlternatePair | undefined> {
    const entries = this.database.table<unknown, string>('units');
    const id = keyDomainId(binding.ownerId, binding.key);
    const pinPrimary = binding.method === 'pin-argon2id';
    const alternateId = pinPrimary ? localPasskeyId(id) : localPinId(id);

    try {
      const result = await this.database.transaction('r', this.database.keys, entries, async () => {
        const entry = await entries.get(alternateId);
        const row = alternatePairSchema.safeParse(entry);

        if (!row.success || row.data.id !== alternateId) {
          return undefined;
        }

        const pair = {
          resource: wrapperOrder(row.data, pinPrimary),
          custody: wrapperOrder(row.data.custody, pinPrimary),
        };

        if (!validatePair(pair) || wrappingAad(binding) !== wrappingAad(pair.resource.primary.context)) {
          return undefined;
        }

        const matches = await this.matchesCurrentPair(pair);

        return matches ? pair : undefined;
      });

      return result;
    } catch (error) {
      throw storageError(error);
    }
  }

  private async matchesCurrentPair({ resource, custody }: AlternatePair): Promise<boolean> {
    const { ownerId, key } = resource.primary.context;
    const prefix = bindingPrefix(ownerId, key);
    const rows = await this.database.keys.where(':id').startsWith(prefix).toArray();
    const current = await this.database.keys.get(wrapperId(custody.primary));

    return (
      rows.every(({ id }) => Number(id.slice(prefix.length, -1)) <= key.generation) &&
      rows.some((row) => matchesWrapper(row, resource.primary)) &&
      matchesWrapper(current, custody.primary)
    );
  }

  private async addAlternatePair(pair: AlternatePair, signal: AbortSignal): Promise<void> {
    const { primary } = pair.resource;
    const id = wrapperId(primary);
    const alternateId = primary.context.method === 'pin-argon2id' ? localPasskeyId(id) : localPinId(id);

    if (!validatePair(pair)) {
      throw new VaultError('corrupt');
    }

    const entry = storedPair(alternateId, pair);

    await this.commitAlternate(signal, async (entries) => {
      const existing = await entries.get(alternateId);
      const matches = await this.matchesCurrentPair(pair);

      if (!matches || (existing !== undefined && !localPasskeySchema.safeParse(existing).success)) {
        throw new VaultError('revision-conflict');
      }

      await entries.put(entry);
    });
  }

  private async addLocalPasskey(pin: WrappedKey, passkey: WrappedKey, signal: AbortSignal): Promise<void> {
    const primary = wrappedKeySchema.safeParse(pin);
    const alternate = wrappedKeySchema.safeParse(passkey);

    if (!primary.success || !alternate.success || !isLocalPasskeyOf(primary.data.context, alternate.data.context)) {
      throw new VaultError('corrupt');
    }

    const id = wrapperId(primary.data);
    const alternateId = localPasskeyId(id);

    await this.commitAlternate(signal, async (entries) => {
      const current = await this.database.keys.get(id);

      const existing = await entries.get(alternateId);

      if (!matchesWrapper(current, primary.data) || existing !== undefined) {
        throw new VaultError('revision-conflict');
      }

      await entries.add({ id: alternateId, pin: primary.data, passkey: alternate.data });
    });
  }

  private commitAlternate(
    signal: AbortSignal,
    write: (entries: Table<StoredAlternate, string>) => Promise<void>,
  ): Promise<void> {
    const entries = this.database.table<StoredAlternate, string>('units');

    return writeVault(this.database, signal, () => write(entries));
  }

  private async read<T>(store: string, id: string): Promise<T | undefined> {
    try {
      const value = await this.database.table<T, string>(store).get(id);

      return value;
    } catch (error) {
      throw storageError(error);
    }
  }

  private async change<T>(store: string, id: string, update: (current: T | undefined) => T): Promise<T> {
    const table = this.database.table<T, string>(store);

    try {
      const updated = await this.database.transaction('rw', table, async () => {
        const current = await table.get(id);
        const next = update(current);

        await table.put(next);

        return next;
      });

      return updated;
    } catch (error) {
      throw storageError(error);
    }
  }
}
