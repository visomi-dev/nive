import { appendFile, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { assistantQueueName } from '@nive/backend-assistant';
import type { DatabaseResource } from '@visomi-stack/backend-db';
import type { Redis } from 'ioredis';
import { expect } from 'vitest';

import type { FixtureDocument, WorkerMessage } from './assistant-isolation-worker';

export class IsolationFailure extends Error {}

export function requireIsolation(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new IsolationFailure(message);
  }
}

type Surface =
  'Redis' | 'Redis commands' | 'PostgreSQL' | 'stdout' | 'stderr' | 'telemetry' | 'worker log' | 'error' | 'result';

export function markerAudit(people: readonly FixtureDocument[]) {
  const markers = new Map(
    people.flatMap(({ document, result, error }) => [
      [document, document],
      [result, document],
      [error, undefined],
    ]),
  );
  const pattern = /vis673_[a-f0-9]{32}/g;

  function containsLeak(content: string, allowed?: string) {
    for (const [marker] of content.matchAll(pattern)) {
      if (markers.has(marker) && (allowed === undefined || markers.get(marker) !== allowed)) {
        return true;
      }
    }

    return false;
  }

  function inspect(surface: Surface, content: string, allowed?: string) {
    requireIsolation(!containsLeak(content, allowed), `Private marker found in ${surface}`);
  }

  function checkOutputControl(worker: { stdout: readonly string[]; stderr: readonly string[] }, marker: string) {
    for (const surface of ['stdout', 'stderr'] as const) {
      const output = worker[surface].join('');

      requireIsolation(output.includes(marker), `Child output control did not reach ${surface}`);
      expect(() => inspect(surface, output)).toThrow(`Private marker found in ${surface}`);
    }

    process.stdout.write('Rejected child output markers on stdout and stderr.\n');
  }

  return { containsLeak, inspect, checkOutputControl };
}

export async function inspectWorker(
  worker: { stdout: readonly string[]; stderr: readonly string[]; telemetryDir: string },
  audit: ReturnType<typeof markerAudit>,
) {
  audit.inspect('stdout', worker.stdout.join(''));
  audit.inspect('stderr', worker.stderr.join(''));
  const files = await readdir(worker.telemetryDir);

  for (const name of files) {
    const content = await readFile(join(worker.telemetryDir, name), 'utf8');

    audit.inspect(name === 'logs.jsonl' ? 'worker log' : 'telemetry', content);
  }
}

function quote(identifier: string) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export async function inspectPostgres(database: DatabaseResource, audit: ReturnType<typeof markerAudit>) {
  const { rows: tables } = await database.pool.query<{ schema: string; name: string }>(`
    SELECT n.nspname AS schema, c.relname AS name FROM pg_class c
    JOIN pg_namespace n ON c.relnamespace = n.oid
    WHERE c.relkind IN ('r', 'p', 'm', 'f') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  `);

  for (const { schema, name } of tables) {
    const relation = `${quote(schema)}.${quote(name)}`;
    const { rows } = await database.pool.query<{ data: string }>(
      `SELECT row_to_json(t)::text AS data FROM ${relation} t`,
    );

    for (const { data } of rows) {
      audit.inspect('PostgreSQL', data);

      // PostgreSQL renders bytea columns as hex in JSON.
      for (const [hex] of data.matchAll(/(?<=\\x)(?:[a-f0-9]{2})+/g)) {
        audit.inspect('PostgreSQL', Buffer.from(hex, 'hex').toString());
      }
    }
  }
}

export async function inspectRedis(redis: Redis, audit: ReturnType<typeof markerAudit>) {
  let cursor = '0';

  do {
    const [next, keys] = await redis.scan(cursor, 'COUNT', 500);

    cursor = next;

    for (const key of keys) {
      audit.inspect('Redis', key);
      const type = await redis.type(key);
      const values = {
        string: () => redis.get(key),
        hash: () => redis.hgetall(key),
        list: () => redis.lrange(key, 0, -1),
        set: () => redis.smembers(key),
        zset: () => redis.zrange(key, '0', '-1', 'WITHSCORES'),
        stream: () => redis.xrange(key, '-', '+'),
      };

      if (type !== 'none') {
        requireIsolation(Object.hasOwn(values, type), 'Unexpected Redis value type');

        const content = await values[type as keyof typeof values]();

        audit.inspect('Redis', JSON.stringify(content));
      }
    }
  } while (cursor !== '0');
}

export async function proveDetector(
  database: DatabaseResource,
  redis: Redis,
  worker: Parameters<typeof inspectWorker>[0] & { messages: readonly WorkerMessage[] },
  [first, second]: readonly { source: FixtureDocument; jobIds: readonly string[] }[],
  audit: ReturnType<typeof markerAudit>,
) {
  const queueKey = `bull:${assistantQueueName}:meta`;
  const log = join(worker.telemetryDir, 'logs.jsonl');
  const victim = worker.messages.find((event) => event.kind === 'result' && event.jobId === second.jobIds[0]);

  requireIsolation(victim?.kind === 'result', 'Missing result for detector control');

  await redis.hset(queueKey, 'isolation-test-fault', first.source.document);

  await expect(inspectRedis(redis, audit)).rejects.toThrow('Private marker found in Redis');

  await database.pool.query('CREATE TABLE isolation_test_fault (value bytea)');

  await database.pool.query('INSERT INTO isolation_test_fault VALUES ($1)', [Buffer.from(first.source.error)]);

  await expect(inspectPostgres(database, audit)).rejects.toThrow('Private marker found in PostgreSQL');

  await appendFile(log, `${JSON.stringify({ message: first.source.result })}\n`);

  await expect(inspectWorker(worker, audit)).rejects.toThrow('Private marker found in worker log');

  const mixed = JSON.stringify([victim.proposal, first.source.result]);

  expect(() => audit.inspect('result', mixed, second.source.document)).toThrow('Private marker found in result');

  process.stdout.write('Rejected planted markers in Redis, PostgreSQL, worker log, and another person’s result.\n');
}
