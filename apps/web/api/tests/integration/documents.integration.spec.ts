import { randomBytes, randomUUID } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';

import { AssistantJobStore, cleanDocumentStorage, documentPartKey, documentsForJob } from '@nive/backend-assistant';
import { authSchema, documentSchema } from '@visomi-stack/backend-db';
import { createPrivateObjects, type PrivateObjects } from '@visomi-stack/backend-shared';
import { testBackupS3 } from '@visomi-stack/dev-testing/s3';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import type { Principal } from '../../src/auth/shared/identity';
import { DocumentService } from '../../src/documents/service';

import { authenticationFixture, password } from './support/auth';

const { documents, assistantJobDocuments, documentLimits } = documentSchema;
const { partBytes, fileBytes, accountBytes, pageSize } = documentLimits;
const path = '/documents';
const contentType = 'application/octet-stream';
const expired = sql`clock_timestamp() - interval '1 second'`;
let bucket: PrivateObjects;

beforeAll(() => {
  vi.stubEnv('DOCUMENT_STORAGE', 'on');
});
afterAll(() => vi.unstubAllEnvs());

const objects = {
  put: vi.fn<PrivateObjects['put']>((...args) => bucket.put(...args)),
  get: vi.fn<PrivateObjects['get']>((...args) => bucket.get(...args)),
  delete: vi.fn<PrivateObjects['delete']>((...args) => bucket.delete(...args)),
};
const fixture = authenticationFixture({ appOptions: { documentObjects: objects } });

beforeAll(async () => {
  const s3 = await testBackupS3(fixture.compose);

  bucket = createPrivateObjects({ NODE_ENV: 'test', ...s3.environment })!;
}, 120_000);

type Browser = Awaited<ReturnType<typeof fixture.client>>;
type Account = Awaited<ReturnType<typeof fixture.signup>>;

function call(browser: Browser, method: string, target: string, init: RequestInit = {}) {
  return fetch(new URL(target, fixture.origin), {
    ...init,
    method,
    headers: {
      cookie: browser.cookie,
      origin: fixture.origin,
      'x-csrf-token': browser.csrf,
      ...init.headers,
    },
  });
}

function start(browser: Browser, ciphertextBytes: number, headers: Record<string, string> = {}) {
  return call(browser, 'POST', path, {
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ ciphertextBytes }),
  });
}

async function reserve(owner: Account, ciphertextBytes: number) {
  const response = await start(owner.browser, ciphertextBytes);

  expect(response.status).toBe(201);
  const body = await response.json();

  expect(body).toEqual({ id: expect.any(String), expiresAt: expect.any(String), partBytes });

  return { id: body.id as string, userId: owner.userId, ciphertextBytes };
}

const documentPath = (id: string) => `${path}/${id}`;
const partPath = (id: string, part: number) => `${documentPath(id)}/parts/${part}`;
const complete = (browser: Browser, id: string) => call(browser, 'POST', `${documentPath(id)}/complete`);
const part = (browser: Browser, id: string, number: number, body: Uint8Array<ArrayBuffer>) =>
  call(browser, 'PUT', partPath(id, number), { headers: { 'content-type': contentType }, body });

async function ready(owner: Account, bytes: Buffer<ArrayBuffer>) {
  const document = await reserve(owner, bytes.length);

  await expectStatus(part(owner.browser, document.id, 1, bytes), 204);

  await expectStatus(complete(owner.browser, document.id), 200);

  return document;
}

async function responseJson(response: Promise<Response>) {
  const result = await response;

  return result.json();
}

async function expectStatus(response: Promise<Response>, status: number) {
  const result = await response;

  expect(result.status).toBe(status);

  await result.body?.cancel();
}

async function reply(response: Promise<Response>, status: number, code: string) {
  const result = await response;

  expect(result.status).toBe(status);

  await expect(result.json()).resolves.toEqual({ error: code });
}

it('requires a full session, origin and CSRF proof, and shares the vault account rate limit', async () => {
  const browser = await fixture.client();

  await reply(start(browser, 32), 401, 'authentication_required');

  const signup = await browser.call('POST', '/password/sign-up', { email: `${randomUUID()}@example.test`, password });

  expect(signup.status).toBe(201);

  await reply(start(browser, 32), 403, 'account_verification_required');

  const owner = await fixture.signup();

  await reply(start(owner.browser, 32, { 'x-csrf-token': 'synthetic-invalid' }), 403, 'csrf_invalid');

  await reply(start(owner.browser, 32, { origin: 'https://example.test' }), 403, 'csrf_invalid');

  await reply(call(owner.browser, 'GET', path, { headers: { 'sec-fetch-site': 'cross-site' } }), 403, 'csrf_invalid');

  for (let hit = 0; hit < 60; hit++) {
    const response = await call(owner.browser, 'GET', path);

    expect(response.status).toBe(200);

    await response.body?.cancel();
  }

  await reply(call(owner.browser, 'GET', '/vault/policy'), 429, 'rate_limited');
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

it('reuses an immutable part after an interrupted write and reclaims an abandoned upload', async () => {
  const owner = await fixture.signup();
  const document = await reserve(owner, partBytes + 7);
  const bytes = randomBytes(partBytes);
  const key = documentPartKey(document, 1);

  objects.put.mockImplementationOnce(async () => {
    await bucket.put(key, bytes);

    throw new Error('synthetic_lost_bucket_acknowledgement');
  });

  await reply(part(owner.browser, document.id, 1, bytes), 503, 'document_storage_unavailable');

  await expectStatus(part(owner.browser, document.id, 1, bytes), 204);

  await fixture.db.update(documents).set({ cleanupAt: expired }).where(eq(documents.id, document.id));

  await reply(part(owner.browser, document.id, 2, randomBytes(7)), 404, 'not_found');

  await expect(cleanDocumentStorage(fixture.db, objects)).resolves.toBe('none');

  await expect(bucket.get(key, bytes.length)).resolves.toEqual(bytes);

  const [queued] = await fixture.db.select().from(documents).where(eq(documents.id, document.id));

  expect(queued.state).toBe('deleting');

  await fixture.db.update(documents).set({ cleanupAt: expired }).where(eq(documents.id, document.id));

  await expect(cleanDocumentStorage(fixture.db, objects)).resolves.toBe('deleted');

  await expect(bucket.get(key, bytes.length)).rejects.toThrow('object_storage_unavailable');

  await expect(fixture.db.select().from(documents).where(eq(documents.id, document.id))).resolves.toEqual([]);
});

it('limits worker handles to a job, enforces shared ownership in SQL and deletes job references', async () => {
  const owner = await fixture.signup();
  const other = await fixture.signup();
  const data = randomBytes(32);
  const otherData = randomBytes(32);
  const document = await ready(owner, data);
  const another = await ready(owner, otherData);
  const pending = await reserve(owner, 32);
  const store = new AssistantJobStore(fixture.db);
  const expiresAt = new Date(Date.now() + 600_000);
  const job = await store.create(owner.userId, expiresAt);
  const sibling = await store.create(owner.userId, expiresAt);
  const otherJob = await store.create(other.userId, expiresAt);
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

  await expectStatus(call(owner.browser, 'DELETE', documentPath(document.id)), 204);

  await expect(
    fixture.db.select().from(assistantJobDocuments).where(eq(assistantJobDocuments.documentId, document.id)),
  ).resolves.toEqual([]);

  await expect(buffer(handles[0].open())).rejects.toThrow('document_unavailable');

  await expect(bucket.get(documentPartKey(document, 1), data.length)).rejects.toThrow('object_storage_unavailable');

  const siblings = await collect(sibling);

  expect(siblings).toHaveLength(1);

  await expect(buffer(siblings[0].open())).resolves.toEqual(otherData);
}, 20_000);

it('keeps a failed delete durable and retries it with the document hidden', async () => {
  const owner = await fixture.signup();
  const document = await ready(owner, randomBytes(32));
  const target = documentPath(document.id);

  objects.delete.mockRejectedValueOnce(new Error('synthetic_bucket_unavailable'));

  await expectStatus(call(owner.browser, 'DELETE', target), 202);

  await expectStatus(call(owner.browser, 'DELETE', target), 202);

  await reply(call(owner.browser, 'GET', target), 404, 'not_found');

  await expect(responseJson(call(owner.browser, 'GET', path))).resolves.toEqual({ items: [], next: null });

  await expect(bucket.get(documentPartKey(document, 1), document.ciphertextBytes)).resolves.toHaveLength(32);

  const [queued] = await fixture.db.select().from(documents).where(eq(documents.id, document.id));

  expect(queued.state).toBe('deleting');

  await fixture.db.update(documents).set({ cleanupAt: expired }).where(eq(documents.id, document.id));

  await expect(cleanDocumentStorage(fixture.db, objects)).resolves.toBe('deleted');

  await expect(bucket.get(documentPartKey(document, 1), document.ciphertextBytes)).rejects.toThrow(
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

  objects.get.mockImplementationOnce((key, bytes, signal) => bucket.get(key, bytes, signal));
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
