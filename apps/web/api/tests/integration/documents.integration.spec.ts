import { randomBytes, randomUUID } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';

import { cleanDocumentStorage, documentPartKey, documentsForJob } from '@nive/backend-assistant';
import { assistantSchema, authSchema, documentSchema } from '@visomi-stack/backend-db';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';

import type { Principal } from '../../src/auth/shared/identity';
import { DocumentService } from '../../src/documents/service';

import { password } from './support/auth';
import { contentType, documentFixture, expectStatus, expired, path, reply, responseJson } from './support/documents';

const { documents, assistantJobDocuments, documentLimits } = documentSchema;
const { partBytes, fileBytes, accountBytes, pageSize } = documentLimits;
const storage = documentFixture();
const { fixture, objects, call, start, reserve, ready, complete, part, documentPath, partPath } = storage;
const quiet = sql`clock_timestamp() - interval '2 minutes'`;

it('requires a full session, origin and CSRF proof, and isolates its allowance from vault requests', async () => {
  const browser = await fixture.client();

  await reply(start(browser, 32), 401, 'authentication_required');

  const signup = await browser.call('POST', '/password/sign-up', { email: `${randomUUID()}@example.test`, password });

  expect(signup.status).toBe(201);

  await reply(start(browser, 32), 403, 'account_verification_required');

  const owner = await fixture.signup();

  await reply(start(owner.browser, 32, { 'x-csrf-token': 'synthetic-invalid' }), 403, 'csrf_invalid');

  await reply(start(owner.browser, 32, { origin: 'https://example.test' }), 403, 'csrf_invalid');

  await reply(call(owner.browser, 'GET', path, { headers: { 'sec-fetch-site': 'cross-site' } }), 403, 'csrf_invalid');

  const { id } = await reserve(owner, 32);
  const { rateLimits } = authSchema;
  const sharedAllowance = () =>
    fixture.db.select({ attempts: rateLimits.attempts }).from(rateLimits).where(eq(rateLimits.key, 'global'));
  const before = await sharedAllowance();
  const wrongSize = randomBytes(31);

  await expectStatus(part(owner.browser, id, 1, randomBytes(32)), 204);

  for (let hit = 2; hit < 60; hit++) {
    await reply(part(owner.browser, id, 1, wrongSize), 400, 'document_part_size');
  }

  await reply(part(owner.browser, id, 1, wrongSize), 429, 'rate_limited');

  await expect(sharedAllowance()).resolves.toEqual(before);

  await expectStatus(call(owner.browser, 'GET', '/vault/policy'), 200);
}, 20_000);

it('accepts bounded binary parts and streams the exact opaque bytes to the owner', async () => {
  const owner = await fixture.signup();
  const other = await fixture.signup();
  const bytes = randomBytes(partBytes + 17);
  const { id } = await reserve(owner, bytes.length);
  const target = documentPath(id);
  const first = bytes.subarray(0, partBytes);
  const last = bytes.subarray(partBytes);

  await reply(call(owner.browser, 'GET', target), 404, 'not_found');

  await reply(complete(owner.browser, id), 409, 'document_upload_incomplete');

  await reply(part(owner.browser, id, 2, last), 409, 'document_part_order');

  await reply(part(owner.browser, id, 1, last), 400, 'document_part_size');

  await reply(part(owner.browser, id, 1, randomBytes(partBytes + 1)), 413, 'document_size_invalid');

  await reply(
    call(owner.browser, 'PUT', partPath(id, 1), { body: last, headers: { 'content-type': 'image/png' } }),
    415,
    'document_content_type',
  );

  await reply(
    call(owner.browser, 'PUT', partPath(id, 1), {
      body: gzipSync(last),
      headers: { 'content-type': contentType, 'content-encoding': 'gzip' },
    }),
    415,
    'document_content_type',
  );

  await reply(part(other.browser, id, 1, first), 404, 'not_found');

  await reply(complete(other.browser, id), 404, 'not_found');

  await expectStatus(part(owner.browser, id, 1, first), 204);

  await expectStatus(part(owner.browser, id, 1, first), 204);

  await reply(part(owner.browser, id, 1, randomBytes(partBytes)), 409, 'document_part_conflict');

  await expectStatus(part(owner.browser, id, 2, last), 204);

  await reply(part(owner.browser, id, 3, last), 409, 'document_part_order');

  const completed = await complete(owner.browser, id);
  const stored = await completed.json();

  expect(completed.status).toBe(200);
  expect(stored).toEqual({ id, ciphertextBytes: bytes.length, createdAt: expect.any(String) });

  await expect(responseJson(complete(owner.browser, id))).resolves.toEqual(stored);

  await expect(responseJson(call(owner.browser, 'GET', path))).resolves.toEqual({ items: [stored], next: null });

  await expect(responseJson(call(other.browser, 'GET', path))).resolves.toEqual({ items: [], next: null });

  await reply(call(other.browser, 'GET', target), 404, 'not_found');

  await reply(call(other.browser, 'DELETE', target), 404, 'not_found');

  const head = await call(owner.browser, 'HEAD', target);
  const download = await call(owner.browser, 'GET', target);

  for (const response of [head, download]) {
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(bytes.length));
    expect(response.headers.get('content-type')).toBe(contentType);
    expect(response.headers.get('content-disposition')).toBe('attachment');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('location')).toBe(false);
  }

  const headBytes = await head.arrayBuffer();
  const downloadedBytes = await download.arrayBuffer();

  expect(headBytes.byteLength).toBe(0);
  expect(Buffer.from(downloadedBytes)).toEqual(bytes);
}, 20_000);

it('rejects metadata and oversized or malformed requests before reserving storage', async () => {
  const { browser } = await fixture.signup();
  const headers = { 'content-type': 'application/json' };
  const raw = (body: string) => call(browser, 'POST', path, { body, headers });

  await reply(raw('{'), 400, 'request_invalid');

  await reply(
    raw(JSON.stringify({ ciphertextBytes: 20, name: 'invented.pdf', type: 'application/pdf' })),
    400,
    'request_invalid',
  );

  await reply(raw(' '.repeat(1025)), 413, 'document_size_invalid');

  await reply(start(browser, 0), 400, 'request_invalid');

  await reply(start(browser, fileBytes + 1), 413, 'document_size_invalid');

  await expectStatus(start(browser, fileBytes), 201);
});

it('serializes concurrent starts from different sessions and counts pending reservations against one account', async () => {
  const owner = await fixture.signup();
  const other = await fixture.signup();
  const secondSession = await fixture.client();
  const signIn = await secondSession.call('POST', '/password/sign-in', { email: owner.email, password });

  expect(signIn.status).toBe(202);
  const verify = await secondSession.call('POST', '/password/verify', {
    flowId: signIn.data.flowId,
    factor: { kind: 'email', code: fixture.lastCode(owner.email) },
  });

  expect(verify.status).toBe(200);
  const alreadyReserved = accountBytes - partBytes;

  await fixture.db.insert(documents).values(
    Array.from({ length: Math.ceil(alreadyReserved / fileBytes) }, (_, index) => ({
      userId: owner.userId,
      ciphertextBytes: Math.min(fileBytes, alreadyReserved - index * fileBytes),
      cleanupAt: new Date(Date.now() + 3_600_000),
    })),
  );

  const results = await Promise.all([start(owner.browser, partBytes), start(secondSession, partBytes)]);

  expect(results.map(({ status }) => status)).toEqual(expect.arrayContaining([201, 409]));
  const rejected = results.find(({ status }) => status === 409)!;

  await expect(rejected.json()).resolves.toEqual({ error: 'document_quota_exceeded' });

  await reply(start(owner.browser, 1), 409, 'document_quota_exceeded');

  await expectStatus(start(other.browser, partBytes), 201);
}, 20_000);

it('paginates completed metadata by document ID', async () => {
  const owner = await fixture.signup();

  await fixture.db.insert(documents).values(
    Array.from({ length: pageSize + 1 }, () => ({
      userId: owner.userId,
      ciphertextBytes: 16,
      receivedBytes: 16,
      state: 'ready' as const,
    })),
  );

  const first = await responseJson(call(owner.browser, 'GET', path));
  const second = await responseJson(call(owner.browser, 'GET', `${path}?after=${first.next}`));

  expect(first.items).toHaveLength(pageSize);
  expect(first.next).toBe(first.items[pageSize - 1].id);
  expect(second.items).toHaveLength(1);
  expect(second.items[0].id > first.next).toBe(true);
  expect(second.next).toBeNull();
});

it('limits worker handles to a job, enforces shared ownership in SQL and deletes job references', async () => {
  const owner = await fixture.signup();
  const other = await fixture.signup();
  const data = randomBytes(32);
  const otherData = randomBytes(32);
  const document = await ready(owner, data);
  const another = await ready(owner, otherData);
  const pending = await reserve(owner, 32);
  const { assistantJobs } = assistantSchema;
  const expiresAt = new Date(Date.now() + 600_000);
  const job = randomUUID();
  const sibling = randomUUID();
  const otherJob = randomUUID();

  await fixture.db.insert(assistantJobs).values([
    { id: job, userId: owner.userId, expiresAt },
    { id: sibling, userId: owner.userId, expiresAt },
    { id: otherJob, userId: other.userId, expiresAt },
  ]);

  const link = (userId: string, jobId: string, documentId: string) =>
    fixture.db.insert(assistantJobDocuments).values({ userId, jobId, documentId });

  await link(owner.userId, job, document.id);

  await link(owner.userId, sibling, another.id);

  await link(owner.userId, job, pending.id);

  await expect(link(owner.userId, otherJob, document.id)).rejects.toMatchObject({
    cause: { code: '23503', constraint: 'assistant_job_documents_job_owner_fk' },
  });

  await expect(link(other.userId, otherJob, document.id)).rejects.toMatchObject({
    cause: { code: '23503', constraint: 'assistant_job_documents_document_owner_fk' },
  });

  const collect = async (id: string) => {
    const handles = [];

    for await (const handle of documentsForJob(fixture.db, objects, id)) {
      handles.push(handle);
    }

    return handles;
  };

  await expect(collect(otherJob)).resolves.toEqual([]);

  const handles = await collect(job);

  expect(handles).toHaveLength(1);
  expect(handles[0]).toEqual({ ciphertextBytes: data.length, open: expect.any(Function) });

  await expect(buffer(handles[0].open())).resolves.toEqual(data);

  await fixture.db.update(documents).set({ lastPartWriteAt: quiet }).where(eq(documents.id, document.id));

  await expectStatus(call(owner.browser, 'DELETE', documentPath(document.id)), 204);

  await expect(
    fixture.db.select().from(assistantJobDocuments).where(eq(assistantJobDocuments.documentId, document.id)),
  ).resolves.toEqual([]);

  await expect(buffer(handles[0].open())).rejects.toThrow('document_unavailable');

  await expect(storage.bucket.get(documentPartKey(document, 1), data.length)).rejects.toThrow(
    'object_storage_unavailable',
  );

  const siblings = await collect(sibling);

  expect(siblings).toHaveLength(1);

  await expect(buffer(siblings[0].open())).resolves.toEqual(otherData);
}, 20_000);

it('keeps a failed delete durable and retries it with the document hidden', async () => {
  const owner = await fixture.signup();
  const document = await ready(owner, randomBytes(32));
  const target = documentPath(document.id);

  await fixture.db.update(documents).set({ lastPartWriteAt: quiet }).where(eq(documents.id, document.id));

  objects.delete.mockRejectedValueOnce(new Error('synthetic_bucket_unavailable'));

  await expectStatus(call(owner.browser, 'DELETE', target), 202);

  await expectStatus(call(owner.browser, 'DELETE', target), 202);

  await reply(call(owner.browser, 'GET', target), 404, 'not_found');

  await expect(responseJson(call(owner.browser, 'GET', path))).resolves.toEqual({ items: [], next: null });

  await expect(storage.bucket.get(documentPartKey(document, 1), document.ciphertextBytes)).resolves.toHaveLength(32);

  const [queued] = await fixture.db.select().from(documents).where(eq(documents.id, document.id));

  expect(queued.state).toBe('deleting');

  await fixture.db.update(documents).set({ cleanupAt: expired }).where(eq(documents.id, document.id));

  await expect(cleanDocumentStorage(fixture.db, objects)).resolves.toBe('deleted');

  await expect(storage.bucket.get(documentPartKey(document, 1), document.ciphertextBytes)).rejects.toThrow(
    'object_storage_unavailable',
  );

  await reply(call(owner.browser, 'DELETE', target), 404, 'not_found');
});

it('returns a controlled failure for an unavailable first part and closes an interrupted download', async () => {
  const owner = await fixture.signup();
  const document = await reserve(owner, partBytes + 32);

  await expectStatus(part(owner.browser, document.id, 1, randomBytes(partBytes)), 204);

  await expectStatus(part(owner.browser, document.id, 2, randomBytes(32)), 204);

  await expectStatus(complete(owner.browser, document.id), 200);

  const target = documentPath(document.id);

  objects.get.mockRejectedValueOnce(new Error('synthetic_private_error'));

  await reply(call(owner.browser, 'GET', target), 503, 'document_storage_unavailable');

  objects.get.mockImplementationOnce((key, bytes, signal) => storage.bucket.get(key, bytes, signal));
  let interrupt!: (error: Error) => void;
  const interrupted = new Promise<Buffer>((_resolve, reject) => {
    interrupt = reject;
  });

  objects.get.mockReturnValueOnce(interrupted);
  const response = await call(owner.browser, 'GET', target);

  expect(response.status).toBe(200);
  interrupt(new Error('synthetic_private_error'));

  await expect(response.arrayBuffer()).rejects.toThrow();
});

it('rechecks verification under the owner lock after the request authenticates', async () => {
  const owner = await fixture.signup();
  const { sessions, users } = authSchema;
  const [session] = await fixture.db
    .select()
    .from(sessions)
    .where(sql`${sessions.sess}->>'csrf' = ${owner.browser.csrf}`);
  const { passport } = session.sess as { passport: { user: Principal } };
  const service = new DocumentService(fixture.db, objects);

  await fixture.db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, owner.userId));

  await expect(service.start({ sessionId: session.sid, principal: passport.user }, 32)).rejects.toMatchObject({
    status: 403,
    code: 'account_verification_required',
  });
});
