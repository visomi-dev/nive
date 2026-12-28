import { createRequire } from 'node:module';

import { S3Client, S3Errors } from '@bradenmacdonald/s3-lite-client';
import { is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';

export const schema = createRequire(import.meta.url)('../../libs/backend/db/src/lib/schema.ts');

export const keep = ['drizzle.__drizzle_migrations'];
const fixtureBucket = 'visomi-test-vault-backups';
const fixtureDatabase = '/visomi_auth_test';
const hostedBucketOrigin = 'https://t3.storageapi.dev';

export class StorageError extends Error {}

export function refuse(message) {
  throw new StorageError(message);
}

export const wipeTables = Object.values(schema)
  .filter((value) => is(value, PgTable))
  .map((table) => {
    const { name, schema: namespace = 'public' } = getTableConfig(table);

    return `${namespace}.${name}`;
  })
  .toSorted();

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

export async function inventory(db) {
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

export async function verifyUnversioned(objects, hosted) {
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

export function connectPostgres({ pg }) {
  return new Pool({ connectionString: pg.href, max: 1, connectionTimeoutMillis: 10_000 });
}

export function connectBackup({ s3, bucket }, environment) {
  const hosted = s3.origin === hostedBucketOrigin;

  return new S3Client({
    endPoint: s3.origin,
    pathStyle: !hosted,
    region: hosted ? 'auto' : 'us-east-1',
    bucket,
    accessKey: environment.PRIVATE_S3_ACCESS_KEY,
    secretKey: environment.PRIVATE_S3_SECRET_KEY,
  });
}
