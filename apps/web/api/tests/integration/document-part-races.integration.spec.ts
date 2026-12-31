import { randomBytes } from 'node:crypto';

import { cleanDocumentStorage, documentPartKey } from '@nive/backend-assistant/documents';
import { documentSchema } from '@visomi-stack/backend-db';
import { privateObjectSignatureSeconds } from '@visomi-stack/backend-shared';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { documentFixture, expectStatus, expired, path, reply } from './support/documents';

const { documents, documentLimits } = documentSchema;
const { partBytes } = documentLimits;
const storage = documentFixture();
const { fixture, objects, call, reserve, complete, part, documentPath } = storage;

function pauseWrite() {
  let started!: (issuedAt: Date) => void;
  const writing = new Promise<Date>((resolve) => {
    started = resolve;
  });

  let release!: () => void;
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });

  objects.put.mockImplementationOnce(async (key, bytes, issuedAt) => {
    started(issuedAt!);

    await resume;

    return storage.bucket.put(key, bytes, issuedAt);
  });

  return { writing, release };
}

it.each([true, false])(
  'serializes committed offsets with overlapping PUTs (identical: %s)',
  async (identical) => {
    const owner = await fixture.signup();
    const document = await reserve(owner, partBytes + 32);
    const waitingBytes = randomBytes(partBytes);
    const finalBytes = randomBytes(32);
    const otherBytes = identical ? waitingBytes : randomBytes(partBytes);
    const { writing, release } = pauseWrite();
    const waiting = part(owner.browser, document.id, 1, waitingBytes);

    try {
      await writing;

      const idleTransactions = await fixture.db.execute<{ count: number }>(sql`
      SELECT count(*)::integer AS count FROM pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%'
    `);

      expect(idleTransactions.rows).toEqual([{ count: 0 }]);

      await expectStatus(call(owner.browser, 'GET', path), 200);

      await reply(part(owner.browser, document.id, 2, finalBytes), 409, 'document_part_order');

      await expectStatus(part(owner.browser, document.id, 1, otherBytes), 204);
    } finally {
      release();
    }

    if (identical) {
      await expectStatus(waiting, 204);
    } else {
      await reply(waiting, 409, 'document_part_conflict');
    }

    const [stored] = await fixture.db.select().from(documents).where(eq(documents.id, document.id));

    expect(stored.receivedBytes).toBe(partBytes);

    const storedPart = await storage.bucket.get(documentPartKey(document, 1), partBytes);

    expect(storedPart.equals(otherBytes), 'the stored part matches the winning upload').toBe(true);

    await expectStatus(part(owner.browser, document.id, 2, finalBytes), 204);

    await expectStatus(complete(owner.browser, document.id), 200);
  },
  20_000,
);

it.each(['cancelled', 'expired', 'published'] as const)(
  'retains cleanup through the last admitted write when the upload is %s',
  async (transition) => {
    const owner = await fixture.signup();
    const document = await reserve(owner, 32);
    const bytes = randomBytes(32);
    const key = documentPartKey(document, 1);
    const { writing, release } = pauseWrite();
    const waiting = part(owner.browser, document.id, 1, bytes);

    try {
      const firstIssuedAt = await writing;

      if (transition === 'published') {
        await expectStatus(part(owner.browser, document.id, 1, bytes), 204);

        await expectStatus(complete(owner.browser, document.id), 200);
      }

      if (transition === 'expired') {
        await fixture.db.update(documents).set({ cleanupAt: expired }).where(eq(documents.id, document.id));
      } else {
        await expectStatus(call(owner.browser, 'DELETE', documentPath(document.id)), 202);
      }

      await expect(cleanDocumentStorage(fixture.db, objects)).resolves.toBe('none');

      const [queued] = await fixture.db.select().from(documents).where(eq(documents.id, document.id));

      expect(queued.state).toBe('deleting');
      expect(queued.lastPartWriteAt!.getTime()).toBeGreaterThanOrEqual(firstIssuedAt.getTime());
      expect(queued.cleanupAt!.getTime() - queued.lastPartWriteAt!.getTime()).toBeGreaterThanOrEqual(
        (privateObjectSignatureSeconds + 60) * 1_000,
      );
    } finally {
      release();
    }

    await reply(waiting, 404, 'not_found');

    await expect(storage.bucket.get(key, bytes.length)).resolves.toEqual(bytes);

    // Advance the queued deletion instead of sleeping through the bucket settle window.
    await fixture.db.update(documents).set({ cleanupAt: expired }).where(eq(documents.id, document.id));

    await expect(cleanDocumentStorage(fixture.db, objects)).resolves.toBe('deleted');

    await expect(storage.bucket.get(key, bytes.length)).rejects.toThrow('object_storage_unavailable');

    await expect(fixture.db.select().from(documents).where(eq(documents.id, document.id))).resolves.toEqual([]);
  },
  20_000,
);

it('reuses an immutable part after an interrupted write and reclaims an abandoned upload', async () => {
  const owner = await fixture.signup();
  const document = await reserve(owner, partBytes + 7);
  const bytes = randomBytes(partBytes);
  const key = documentPartKey(document, 1);

  objects.put.mockImplementationOnce(async (...args) => {
    await storage.bucket.put(...args);

    throw new Error('synthetic_lost_bucket_acknowledgement');
  });

  await reply(part(owner.browser, document.id, 1, bytes), 503, 'document_storage_unavailable');

  await expectStatus(part(owner.browser, document.id, 1, bytes), 204);

  await fixture.db.update(documents).set({ cleanupAt: expired }).where(eq(documents.id, document.id));

  await reply(part(owner.browser, document.id, 2, randomBytes(7)), 404, 'not_found');

  await expect(cleanDocumentStorage(fixture.db, objects)).resolves.toBe('none');

  const storedPart = await storage.bucket.get(key, bytes.length);

  expect(storedPart.equals(bytes), 'the stored part survives the retry and expiry').toBe(true);

  const [queued] = await fixture.db.select().from(documents).where(eq(documents.id, document.id));

  expect(queued.state).toBe('deleting');

  await fixture.db.update(documents).set({ cleanupAt: expired }).where(eq(documents.id, document.id));

  await expect(cleanDocumentStorage(fixture.db, objects)).resolves.toBe('deleted');

  await expect(storage.bucket.get(key, bytes.length)).rejects.toThrow('object_storage_unavailable');

  await expect(fixture.db.select().from(documents).where(eq(documents.id, document.id))).resolves.toEqual([]);
});
