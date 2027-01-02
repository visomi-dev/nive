import { VaultError } from '@visomi-stack/shared-db';

import type { ReplicaPin } from '../sync/replica';

import type { ReplicaDatabase, StoredReplicaUnit } from './database';
import type { StoredOutbox } from './replica-outbox';

type Key = string | string[];
type Row<T> = { key: Key; value: T };
type Rows = {
  pins: Map<string, Row<unknown>>;
  units: Map<string, Row<unknown>>;
  outbox: Map<string, Row<unknown>>;
};

type Table<T> = {
  get: (key: Key) => Promise<T | undefined>;
  put: (value: T, key: Key) => Promise<unknown>;
  delete: (key: Key) => Promise<void>;
};

export type ReplicaTables = {
  pins: Table<ReplicaPin>;
  units: Table<StoredReplicaUnit>;
  outbox: Table<StoredOutbox>;
  table: <T>(store: keyof Rows) => Table<T>;
  scopeUnits: (id: string) => Promise<Row<StoredReplicaUnit>[]>;
};

export const membershipKey = (id: string) => JSON.stringify(['membership', id]);
export const attemptKey = (id: string) => JSON.stringify(['bootstrap-attempt', id]);
export const retiredKey = (id: string) => JSON.stringify(['bootstrap-retired', id]);
export const associationKey = (id: string) => ['local-draft', id];

export function diskTables(database: ReplicaDatabase): ReplicaTables {
  const table = <T>(store: keyof Rows) => database.table<T, Key>(store);

  return {
    pins: table('pins'),
    units: table('units'),
    outbox: table('outbox'),
    table,
    scopeUnits: async (id) => {
      const rows: Row<StoredReplicaUnit>[] = [];
      const prefix = tuplePrefix(id);

      await database.units
        .where(':id')
        .between(prefix, `${prefix}\uffff`)
        .each((value, cursor) => {
          rows.push({ key: String(cursor.primaryKey), value });
        });

      return rows;
    },
  };
}

const tuplePrefix = (id: string) => `${JSON.stringify([id]).slice(0, -1)},`;

export const draftPrefix = (id: string) => JSON.stringify(['local-draft', tuplePrefix(id)]).slice(0, -2);
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

async function readRows(table: Pick<Table<unknown>, 'get'>, keys: readonly Key[]): Promise<Rows['pins']> {
  const rows: Rows['pins'] = new Map();

  for (const key of keys) {
    const value = await table.get(key);

    if (value !== undefined) {
      rows.set(JSON.stringify(key), { key, value });
    }
  }

  return rows;
}

export async function replicaRows(database: ReplicaDatabase, id: string): Promise<Rows> {
  const disk = diskTables(database);
  const pins = await readRows(disk.pins, [
    id,
    membershipKey(id),
    membershipKey(JSON.stringify(['bootstrap', id])),
    attemptKey(id),
    retiredKey(id),
  ]);
  const unitRows = await disk.scopeUnits(id);
  const units = new Map(unitRows.map((row) => [JSON.stringify(row.key), row]));
  const drafts = await database.outbox.where(':id').startsWith(draftPrefix(id)).primaryKeys();
  const outbox = await readRows(disk.outbox, [id, associationKey(id), ...drafts]);

  return { pins, units, outbox };
}

function memoryTables(rows: Rows): ReplicaTables {
  const table = <T>(store: keyof Rows): Table<T> => ({
    get: async (key) => structuredClone(rows[store].get(JSON.stringify(key))?.value as T | undefined),
    put: async (value, key) => {
      rows[store].set(JSON.stringify(key), { key, value: structuredClone(value) });
    },
    delete: async (key) => {
      rows[store].delete(JSON.stringify(key));
    },
  });

  return {
    pins: table('pins'),
    units: table('units'),
    outbox: table('outbox'),
    table,
    scopeUnits: async (id) =>
      [...rows.units.values()]
        .filter(({ key }) => typeof key === 'string' && key.startsWith(tuplePrefix(id)))
        .map((row) => structuredClone(row) as Row<StoredReplicaUnit>),
  };
}

export class EncryptionUsage {
  private queue: Promise<unknown> = Promise.resolve();

  highWater = 0;
  inMemory = false;
  reconciled = false;

  constructor(private readonly signal: AbortSignal) {}

  record(used: number, inMemory: boolean, reconciliation: boolean): void {
    this.highWater = Math.max(this.highWater, used);
    this.inMemory = inMemory;
    this.reconciled ||= reconciliation;
  }

  serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      this.signal.throwIfAborted();
      const value = await work();

      this.signal.throwIfAborted();

      return value;
    });

    this.queue = result.catch(() => undefined);

    return result;
  }
}

/** One page's encrypted replica for a scope, shared by its connections across lock and unlock. */
export class ReplicaMemory {
  private readonly counters = new Map<string, EncryptionUsage>();
  private readonly lifetime = new AbortController();

  private state?: { base: Rows; rows: Rows };
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly id: string,
    private readonly pendingChanged: (pending: boolean) => void = () => undefined,
  ) {}

  get cancellation(): AbortSignal {
    return this.lifetime.signal;
  }

  assertCurrent(): void {
    this.cancellation.throwIfAborted();
  }

  dispose(): void {
    this.lifetime.abort(new VaultError('stale-operation'));
    this.state = undefined;
    this.counters.clear();
    this.pendingChanged(false);
  }

  get active(): boolean {
    return this.state !== undefined;
  }

  get counterInMemory(): boolean {
    return [...this.counters.values()].some(({ inMemory }) => inMemory);
  }

  encryptionUsage(id: string): EncryptionUsage {
    this.assertCurrent();

    let usage = this.counters.get(id);

    if (!usage) {
      usage = new EncryptionUsage(this.lifetime.signal);
      this.counters.set(id, usage);
    }

    return usage;
  }

  serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);

    this.queue = result.catch(() => undefined);

    return result;
  }

  async read<T>(work: (tables: ReplicaTables) => Promise<T>): Promise<T> {
    this.assertCurrent();
    const result = await work(memoryTables(this.state!.rows));

    this.assertCurrent();

    return result;
  }

  async write<T>(work: (tables: ReplicaTables) => Promise<T>, baseline?: Rows): Promise<T> {
    this.assertCurrent();
    const base = this.state?.base ?? baseline!;
    const source = this.state?.rows ?? base;
    const rows = { pins: new Map(source.pins), units: new Map(source.units), outbox: new Map(source.outbox) };
    const result = await work(memoryTables(rows));

    this.assertCurrent();
    this.state = { base, rows };
    this.pendingChanged(this.hasVolatileWrite());

    return result;
  }

  /** Return atomically once volatile edits are resolved and every disk row is compatible. */
  async restore(database: ReplicaDatabase): Promise<void> {
    const state = this.state;

    if (!state || this.hasVolatileWrite()) {
      return;
    }

    const signal = this.lifetime.signal;
    let abort: (() => void) | undefined;

    try {
      const restored = await database.transaction('rw', database.pins, database.units, database.outbox, async (tx) => {
        this.assertCurrent();
        abort = () => {
          try {
            tx.idbtrans.abort();
          } catch (error) {
            if (!(error instanceof DOMException && error.name === 'InvalidStateError')) {
              throw error;
            }
          }
        };
        signal.addEventListener('abort', abort, { once: true });

        return this.restoreRows(database, state);
      });

      if (restored && !signal.aborted) {
        this.state = undefined;
      }
    } catch {
      // The memory transaction already completed. A later disk-only operation checks IndexedDB independently.
    } finally {
      if (abort) {
        signal.removeEventListener('abort', abort);
      }
    }
  }

  private async restoreRows(database: ReplicaDatabase, state: { base: Rows; rows: Rows }): Promise<boolean> {
    const disk = diskTables(database);
    const current = await replicaRows(database, this.id);

    if (stores.some((store) => !compatible(current[store], state.base[store], state.rows[store]))) {
      return false;
    }

    for (const store of stores) {
      const table = disk.table(store);

      for (const [key, row] of state.rows[store]) {
        if (!equal(current[store].get(key)?.value, row.value)) {
          await table.put(row.value, row.key);
        }
      }

      for (const [key, row] of current[store]) {
        if (!state.rows[store].has(key)) {
          await table.delete(row.key);
        }
      }
    }

    return true;
  }

  private hasVolatileWrite(): boolean {
    const { rows, base } = this.state!;

    return [...rows.outbox].some(([key, row]) => {
      const durable = base.outbox.get(key)?.value;

      if (row.key === this.id) {
        return !equal((row.value as StoredOutbox).value, (durable as StoredOutbox | undefined)?.value);
      }

      const draft = typeof row.key === 'string' && row.key.startsWith(draftPrefix(this.id));

      return draft && !equal(row.value, durable);
    });
  }
}

const stores = ['pins', 'units', 'outbox'] as const;

function compatible(current: Rows['pins'], base: Rows['pins'], next: Rows['pins']): boolean {
  for (const key of new Set([...current.keys(), ...base.keys()])) {
    const value = current.get(key)?.value;

    if (!equal(value, base.get(key)?.value) && !equal(value, next.get(key)?.value)) {
      return false;
    }
  }

  return true;
}
