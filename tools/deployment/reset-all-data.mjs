import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { S3Client, S3Errors } from '@bradenmacdonald/s3-lite-client';
import { is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import { Redis } from 'ioredis';
import { Pool } from 'pg';

const schema = createRequire(import.meta.url)('../../libs/backend/db/src/lib/schema.ts');

const keep = ['drizzle.__drizzle_migrations'];
const prefix = 'vault-backups/';
const fixtureBucket = 'visomi-test-vault-backups';
const fixtureDatabase = '/visomi_auth_test';
const hostedBucketOrigin = 'https://t3.storageapi.dev';

export const traceReset =
  'Jaeger requires a manual reset. Stop Jaeger, delete the jaeger-data volume and any retained snapshots, attach an empty volume at /badger, then restart Jaeger before restarting the gateway.';

class ResetError extends Error {}

function refuse(message) {
  throw new ResetError(message);
}

export const wipeTables = Object.values(schema)
  .filter((value) => is(value, PgTable))
  .map((table) => {
    const { name, schema: namespace = 'public' } = getTableConfig(table);

    return `${namespace}.${name}`;
  })
  .toSorted();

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

function readUrl(value, protocols) {
  const url = URL.parse(value ?? '');

  if (!url || !protocols.includes(url.protocol) || !url.hostname || url.search || url.hash) {
    refuse('Invalid storage connection settings.');
  }

  return url;
}

function requireMatchingEnvironment(environment, { pg, redis, s3, bucket }) {
  if (environment.NODE_ENV === 'test') {
    if (
      [pg, redis, s3].some((url) => url.hostname !== '127.0.0.1' || !url.port) ||
      pg.pathname !== fixtureDatabase ||
      pg.username !== 'visomi_test' ||
      s3.protocol !== 'http:' ||
      bucket !== fixtureBucket ||
      environment.PRIVATE_S3_ACCESS_KEY !== 'visomi_s3_test'
    ) {
      refuse('Test mode requires the isolated Compose storage fixtures.');
    }
  } else if (
    environment.NODE_ENV !== 'production' ||
    pg.pathname !== '/nive' ||
    [pg, redis].some(
      (url) => !url.hostname.endsWith('.railway.internal') || /(?:^|[.-])test(?:[.-]|$)/.test(url.hostname),
    ) ||
    !redis.password ||
    s3.origin !== hostedBucketOrigin ||
    !/^private-files-[a-z0-9]+$/.test(bucket) ||
    /(?:^|-)test(?:-|$)/.test(bucket)
  ) {
    refuse('Production mode requires the expected private Nive storage targets.');
  }
}

export function readTargets(environment) {
  const pg = readUrl(environment.DATABASE_URL, ['postgresql:', 'postgres:']);
  const redis = readUrl(environment.REALTIME_REDIS_URL, ['redis:', 'rediss:']);
  const s3 = readUrl(environment.PRIVATE_S3_ENDPOINT, ['https:', 'http:']);
  const bucket = environment.PRIVATE_S3_BUCKET ?? '';

  if (
    !pg.username ||
    !pg.password ||
    !['', '/', '/0'].includes(redis.pathname) ||
    s3.href !== `${s3.origin}/` ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !environment.PRIVATE_S3_ACCESS_KEY ||
    !environment.PRIVATE_S3_SECRET_KEY
  ) {
    refuse('Invalid storage connection settings.');
  }

  requireMatchingEnvironment(environment, { pg, redis, s3, bucket });

  return { pg, redis, s3, bucket, confirmation: `RESET ${pg.host}${pg.pathname} ${redis.host}/0 ${bucket}` };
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

async function inventory(db) {
  const { rows } = await db.query(`
    SELECT c.oid, n.nspname AS namespace, c.relname AS name, c.relkind AS kind
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'f', 'm')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp_%'
    ORDER BY n.nspname, c.relname
  `);

  return rows;
}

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
  emit(`Backup prefix ${prefix}: ${objects} objects`);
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

async function countObjects(objects) {
  let count = 0;

  for await (const object of objects.listObjects({ prefix })) {
    requireBackupKey(object.key);
    count++;
  }

  return count;
}

function requireBackupKey(key) {
  if (typeof key !== 'string' || !key.startsWith(prefix)) {
    refuse('Object storage returned a key outside the reset prefix.');
  }
}

async function verifyUnversioned(objects, hosted) {
  const response = await objects
    .makeRequest({
      method: 'GET',
      objectName: '',
      query: { versioning: '' },
      statusCode: 200,
      returnBody: true,
    })
    .catch((error) => {
      // Railway Buckets do not support versioning. Other failures still stop the reset.
      if (
        hosted &&
        error instanceof S3Errors.ServerError &&
        error.statusCode === 501 &&
        error.code === 'NotImplemented'
      ) {
        return undefined;
      }

      throw error;
    });

  if (!response) {
    return;
  }

  const config = await response.text();

  if (
    !/<VersioningConfiguration(?:\s[^>]*)?\s*\/\s*>|<VersioningConfiguration(?:\s[^>]*)?>\s*<\/VersioningConfiguration>/.test(
      config,
    )
  ) {
    refuse('The backup bucket must report that versioning has never been enabled.');
  }
}

async function deleteObjects(objects, planned) {
  let deleted = 0;

  // Restart listing at the prefix after each page so deletions cannot invalidate continuation tokens.
  while (deleted < planned) {
    const keys = [];

    for await (const entry of objects.listObjects({ prefix, pageSize: 100, maxResults: 100 })) {
      requireBackupKey(entry.key);
      keys.push(entry.key);
    }

    if (!keys.length || keys.length + deleted > planned) {
      refuse('The backup prefix changed after inspection. Keep writers stopped before retrying.');
    }

    for (const key of keys) {
      await objects.deleteObject(key);

      deleted++;
    }
  }

  const remaining = await countObjects(objects);

  if (remaining !== 0) {
    refuse('The backup prefix changed during deletion. Keep writers stopped before retrying.');
  }

  return deleted;
}

async function flushRedis(redis) {
  await redis.flushdb('SYNC');

  const remaining = await redis.dbsize();

  if (remaining !== 0) {
    refuse('Redis DB 0 refilled during the reset. Keep writers stopped before retrying.');
  }
}

function connectStorage(targets, environment) {
  const hosted = targets.s3.origin === hostedBucketOrigin;

  return {
    pool: new Pool({ connectionString: targets.pg.href, max: 1, connectionTimeoutMillis: 10_000 }),
    redis: new Redis(targets.redis.href, {
      lazyConnect: true,
      connectTimeout: 10_000,
      commandTimeout: 15_000,
      retryStrategy: () => null,
    }),
    objects: new S3Client({
      endPoint: targets.s3.origin,
      pathStyle: !hosted,
      region: hosted ? 'auto' : 'us-east-1',
      bucket: targets.bucket,
      accessKey: environment.PRIVATE_S3_ACCESS_KEY,
      secretKey: environment.PRIVATE_S3_SECRET_KEY,
    }),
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
  emit(
    `Postgres ${targets.pg.host}${targets.pg.pathname}, Redis ${targets.redis.host}/0, bucket ${targets.bucket}/${prefix}`,
  );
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

      const planned = await countObjects(objects);

      printPlan(tables, keys, planned, emit);

      if (apply) {
        stage = 'postgres';

        await postgresReset(db, true);

        emit('Postgres tables truncated. Schema and migration journal retained.');

        stage = 'redis';

        await flushRedis(redis);

        emit(`Redis: cleared DB 0 (inspected ${keys} keys).`);

        stage = 'backup bucket';
        const deleted = await deleteObjects(objects, planned);

        emit(`Backup bucket: deleted ${deleted} objects.`);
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
