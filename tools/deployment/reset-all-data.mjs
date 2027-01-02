import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { Redis } from 'ioredis';

import {
  connectBackup,
  connectPostgres,
  inventory,
  keep,
  readTargets,
  refuse,
  schema,
  StorageError as ResetError,
  verifyUnversioned,
  wipeTables,
} from './data-operation-storage.mjs';

export { readTargets, wipeTables };

const prefixes = ['vault-backups/', schema.documentPrefix];

export const traceReset =
  'Jaeger requires a manual reset. Stop Jaeger, delete the jaeger-volume volume and any retained snapshots, attach an empty volume at /badger, then restart Jaeger before restarting the gateway.';

export function classifyTables(tables, wipe = wipeTables) {
  const names = tables.map(({ namespace, name }) => `${namespace}.${name}`);
  const expected = new Set([...keep, ...wipe]);
  const unknown = names.filter((name) => !expected.has(name));
  const missing = [...expected].filter((name) => !names.includes(name));

  if (!wipe.length || unknown.length || missing.length || tables.some(({ kind }) => kind !== 'r')) {
    refuse(
      `Database inventory refused. Unknown tables: ${JSON.stringify(unknown)}. Missing tables: ${JSON.stringify(missing)}. All targets must be ordinary tables.`,
    );
  }

  return tables.filter((table) => !keep.includes(`${table.namespace}.${table.name}`));
}

export function applyRequested(args, confirmation) {
  const { values } = parseArgs({ args, options: { apply: { type: 'boolean' }, confirm: { type: 'string' } } });

  if (values.apply && values.confirm === confirmation) {
    return true;
  }

  if (values.apply || values.confirm !== undefined) {
    refuse('Reset requires --apply and the exact --confirm token printed by dry-run.');
  }

  return false;
}

const identifier = (name) => `"${name.replaceAll('"', '""')}"`;
const qualified = ({ namespace, name }) => `${identifier(namespace)}.${identifier(name)}`;

async function verifyCascade(db, tables) {
  const oids = tables.map(({ oid }) => oid);
  const {
    rows: [{ unexpected }],
  } = await db.query(
    `
    SELECT EXISTS (
      SELECT FROM pg_catalog.pg_constraint
      WHERE contype = 'f' AND confrelid = ANY($1::oid[]) AND conrelid <> ALL($1::oid[])
      UNION ALL
      SELECT FROM pg_catalog.pg_inherits
      WHERE inhparent = ANY($1::oid[]) AND inhrelid <> ALL($1::oid[])
    ) AS unexpected
  `,
    [oids],
  );

  if (unexpected) {
    refuse('A table outside the wipe inventory would be truncated by CASCADE.');
  }
}

async function countRows(db, tables) {
  const counts = [];

  for (const table of tables) {
    const {
      rows: [{ count }],
    } = await db.query(`SELECT count(*) FROM ${qualified(table)}`);

    counts.push({ table: `${table.namespace}.${table.name}`, count });
  }

  return counts;
}

export function printPlan(tables, keys, objects, emit) {
  for (const { table, count } of tables) {
    emit(`${JSON.stringify(table)}: ${count} rows`);
  }

  emit(`Keep ${keep.join(', ')} and the database schema.`);
  emit(`Redis DB 0: ${keys} keys`);
  for (const { prefix, count } of objects) {
    emit(`Bucket prefix ${prefix}: ${count} objects`);
  }
}

async function postgresReset(db, apply) {
  await db.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');

  try {
    await db.query("SET LOCAL lock_timeout = '10s'");

    const catalog = await inventory(db);
    const tables = classifyTables(catalog);
    const names = tables.map(qualified).join(', ');
    let counts = [];

    if (apply) {
      await db.query(`LOCK TABLE ${names} IN ACCESS EXCLUSIVE MODE`);

      const locked = await inventory(db);
      const verified = classifyTables(locked);

      if (JSON.stringify(locked) !== JSON.stringify(catalog)) {
        refuse('Database inventory changed during the reset.');
      }

      await verifyCascade(db, verified);

      await db.query(`TRUNCATE ${names} RESTART IDENTITY CASCADE`);
    } else {
      await verifyCascade(db, tables);

      const inspected = await countRows(db, tables);

      counts = inspected;
    }

    await db.query('COMMIT');

    return counts;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined);

    throw error;
  }
}

async function countObjects(objects, prefix) {
  let count = 0;

  for await (const object of objects.listObjects({ prefix })) {
    requireScopedKey(object.key, prefix);
    count++;
  }

  return count;
}

function requireScopedKey(key, prefix) {
  if (typeof key !== 'string' || !key.startsWith(prefix)) {
    refuse('Object storage returned a key outside the reset prefix.');
  }
}

async function deleteObjects(objects, { prefix, count: planned }) {
  let deleted = 0;

  // Restart listing at the prefix after each page so deletions cannot invalidate continuation tokens.
  while (deleted < planned) {
    const keys = [];

    for await (const entry of objects.listObjects({ prefix, pageSize: 100, maxResults: 100 })) {
      requireScopedKey(entry.key, prefix);
      keys.push(entry.key);
    }

    if (!keys.length || keys.length + deleted > planned) {
      refuse('The bucket prefix changed after inspection. Keep writers stopped before retrying.');
    }

    for (const key of keys) {
      await objects.deleteObject(key);

      deleted++;
    }
  }

  const remaining = await countObjects(objects, prefix);

  if (remaining !== 0) {
    refuse('The bucket prefix changed during deletion. Keep writers stopped before retrying.');
  }

  return deleted;
}

async function resetBucket(objects, planned, emit) {
  for (const plan of planned) {
    const deleted = await deleteObjects(objects, plan);

    emit(`Bucket prefix ${plan.prefix}: deleted ${deleted} objects.`);
  }
}

async function flushRedis(redis) {
  await redis.flushdb('SYNC');

  const remaining = await redis.dbsize();

  if (remaining !== 0) {
    refuse('Redis DB 0 refilled during the reset. Keep writers stopped before retrying.');
  }
}

function connectStorage(targets, environment) {
  return {
    pool: connectPostgres(targets),
    redis: new Redis(targets.redis.href, {
      lazyConnect: true,
      connectTimeout: 10_000,
      commandTimeout: 15_000,
      retryStrategy: () => null,
    }),
    objects: connectBackup(targets, environment),
  };
}

async function run(args, environment, emit = console.log) {
  const targets = readTargets(environment);
  const apply = applyRequested(args, targets.confirmation);

  emit(
    apply
      ? 'Apply reset. The gateway, trace ingestion, and other writers must be stopped.'
      : 'Dry-run. Storage is read-only.',
  );
  emit(`Postgres ${targets.pg.host}${targets.pg.pathname}, Redis ${targets.redis.host}/0, bucket ${targets.bucket}`);
  emit(`Confirmation token: ${targets.confirmation}`);
  emit(traceReset);

  const { pool, redis, objects } = connectStorage(targets, environment);

  redis.on('error', () => undefined);
  pool.on('error', () => undefined);
  let stage = 'preflight';

  try {
    const db = await pool.connect();

    try {
      const tables = await postgresReset(db, false);

      await redis.connect();

      const cluster = await redis.info('cluster');

      if (!/^cluster_enabled:0\r?$/m.test(cluster)) {
        refuse('Reset requires a standalone, dedicated Redis database.');
      }

      const keys = await redis.dbsize();

      await verifyUnversioned(objects, environment.NODE_ENV === 'production');

      const planned = [];

      for (const prefix of prefixes) {
        const count = await countObjects(objects, prefix);

        planned.push({ prefix, count });
      }

      printPlan(tables, keys, planned, emit);

      if (apply) {
        stage = 'postgres';

        await postgresReset(db, true);

        emit('Postgres tables truncated. Schema and migration journal retained.');

        stage = 'redis';

        await flushRedis(redis);

        emit(`Redis: cleared DB 0 (inspected ${keys} keys).`);

        stage = 'private bucket';

        await resetBucket(objects, planned, emit);

        emit('Complete the Jaeger volume reset before restarting the gateway. Everyone must register again.');
      }
    } finally {
      db.release();
    }
  } catch (error) {
    if (error instanceof ResetError) {
      emit(error.message);
    }

    refuse(`Reset stopped during ${stage}. Earlier completed stages remain applied.`);
  } finally {
    redis.disconnect();

    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void run(process.argv.slice(2), process.env).catch((error) => {
    process.stderr.write(
      `${error instanceof ResetError ? error.message : 'Invalid reset arguments or configuration.'}\n`,
    );
    process.exitCode = 1;
  });
}
