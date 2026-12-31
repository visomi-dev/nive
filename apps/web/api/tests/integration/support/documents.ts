import { documentSchema } from '@visomi-stack/backend-db';
import { createPrivateObjects, type PrivateObjects } from '@visomi-stack/backend-shared';
import { testBackupS3 } from '@visomi-stack/dev-testing/s3';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, vi } from 'vitest';

import { authenticationFixture } from './auth';

const { partBytes } = documentSchema.documentLimits;

export const path = '/documents';
export const contentType = 'application/octet-stream';
const documentPath = (id: string) => `${path}/${id}`;
const partPath = (id: string, part: number) => `${documentPath(id)}/parts/${part}`;

export const expired = sql`clock_timestamp() - interval '1 second'`;

type Browser = Awaited<ReturnType<ReturnType<typeof authenticationFixture>['client']>>;
type Account = Awaited<ReturnType<ReturnType<typeof authenticationFixture>['signup']>>;

export function documentFixture() {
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

  const complete = (browser: Browser, id: string) => call(browser, 'POST', `${documentPath(id)}/complete`);
  const part = (browser: Browser, id: string, number: number, body: Uint8Array<ArrayBuffer>) =>
    call(browser, 'PUT', partPath(id, number), { headers: { 'content-type': contentType }, body });

  async function ready(owner: Account, bytes: Buffer<ArrayBuffer>) {
    const document = await reserve(owner, bytes.length);

    await expectStatus(part(owner.browser, document.id, 1, bytes), 204);

    await expectStatus(complete(owner.browser, document.id), 200);

    return document;
  }

  return {
    fixture,
    objects,
    get bucket() {
      return bucket;
    },
    call,
    start,
    reserve,
    ready,
    complete,
    part,
    documentPath,
    partPath,
  };
}

export async function responseJson(response: Promise<Response>) {
  const result = await response;

  return result.json();
}

export async function expectStatus(response: Promise<Response>, status: number) {
  const result = await response;

  expect(result.status).toBe(status);

  await result.body?.cancel();
}

export async function reply(response: Promise<Response>, status: number, code: string) {
  const result = await response;

  expect(result.status).toBe(status);

  await expect(result.json()).resolves.toEqual({ error: code });
}
