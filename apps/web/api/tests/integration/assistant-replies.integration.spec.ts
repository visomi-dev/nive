import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { assistantSchema, authSchema } from '@visomi-stack/backend-db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { authenticationFixture } from './support/auth';
import { expectStatus, reply } from './support/documents';

beforeAll(() => {
  vi.stubEnv('ASSISTANT_JOBS', 'on');
});
afterAll(() => vi.unstubAllEnvs());

const fixture = authenticationFixture();
const { assistantJobs } = assistantSchema;

type Browser = Awaited<ReturnType<typeof fixture.client>>;

function call(browser: Browser, jobId: string, body?: BodyInit, headers?: Record<string, string>) {
  return fetch(new URL(`/assistant/jobs/${jobId}${body === undefined ? '' : '/reply'}`, fixture.origin), {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      cookie: browser.cookie,
      origin: fixture.origin,
      'x-csrf-token': browser.csrf,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body,
  });
}

async function readyJob(userId: string) {
  const [job] = await fixture.db
    .insert(assistantJobs)
    .values({
      userId,
      state: 'ready',
      expiresAt: new Date(Date.now() + 3_600_000),
      firstResultAt: new Date(),
      resultId: randomUUID(),
    })
    .returning({ id: assistantJobs.id });

  return job.id;
}

it('makes another account’s job indistinguishable from a missing one on reads and replies', async () => {
  const owner = await fixture.signup();
  const stranger = await fixture.signup();
  const id = await readyJob(owner.userId);
  const body = JSON.stringify({ round: 0, action: 'discard', operationId: randomUUID() });

  for (const target of [id, randomUUID()]) {
    await reply(call(stranger.browser, target), 404, 'not_found');

    await reply(call(stranger.browser, target, body), 404, 'not_found');
  }

  await expectStatus(call(owner.browser, id, body), 204);
});

it('requires session and CSRF and takes the target only from the authenticated route', async () => {
  const owner = await fixture.signup();
  const anonymous = await fixture.client();
  const id = await readyJob(owner.userId);
  const other = await readyJob(owner.userId);
  const body = { action: 'request_change', round: 0, operationId: randomUUID() };
  const encoded = JSON.stringify(body);

  await reply(call(anonymous, id, encoded), 401, 'authentication_required');

  await reply(call(owner.browser, id, encoded, { 'x-csrf-token': 'incorrect' }), 403, 'csrf_invalid');

  await reply(call(owner.browser, id, JSON.stringify({ ...body, jobId: other })), 400, 'request_invalid');

  await reply(
    call(owner.browser, id, JSON.stringify({ ...body, request: 'Change the first synthetic line' })),
    400,
    'request_invalid',
  );

  await expectStatus(call(owner.browser, id, encoded), 204);

  await expectStatus(call(owner.browser, id, encoded), 204);

  await reply(
    call(owner.browser, id, JSON.stringify({ ...body, operationId: randomUUID() })),
    409,
    'assistant_reply_conflict',
  );

  const updated = await call(owner.browser, id);
  const untouched = await call(owner.browser, other);

  await expect(updated.json()).resolves.toMatchObject({ state: 'queued', round: 1 });

  await expect(untouched.json()).resolves.toMatchObject({ state: 'ready', round: 0 });
});

it('enforces the 1 KiB limit and rejects malformed or compressed JSON', async () => {
  const owner = await fixture.signup();
  const id = await readyJob(owner.userId);
  const body = JSON.stringify({ round: 0, action: 'discard', operationId: randomUUID() });

  await reply(call(owner.browser, id, body.padEnd(1025)), 413, 'request_invalid');

  await reply(call(owner.browser, id, body.slice(0, -1)), 400, 'request_invalid');

  await reply(call(owner.browser, id, gzipSync(body), { 'content-encoding': 'gzip' }), 400, 'request_invalid');

  await expectStatus(call(owner.browser, id, body.padEnd(1024)), 204);
});

it('rechecks account verification under the identity lock', async () => {
  const owner = await fixture.signup();
  const id = await readyJob(owner.userId);
  const body = JSON.stringify({ round: 0, action: 'discard', operationId: randomUUID() });
  const { users } = authSchema;
  const db = fixture.db;
  const transaction = db.transaction.bind(db);
  const beginReply = vi.spyOn(db, 'transaction').mockImplementationOnce(async (...args) => {
    // Simulate verification changing after the session guard and before the identity is locked.
    await db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, owner.userId));

    return transaction(...args);
  });

  try {
    await reply(call(owner.browser, id, body), 403, 'account_verification_required');

    expect(beginReply).toHaveBeenCalledOnce();
  } finally {
    beginReply.mockRestore();
  }

  await expect(
    db.select({ state: assistantJobs.state }).from(assistantJobs).where(eq(assistantJobs.id, id)),
  ).resolves.toEqual([{ state: 'ready' }]);
});

it('returns a stable error when the reply cannot be saved and accepts a retry', async () => {
  const owner = await fixture.signup();
  const id = await readyJob(owner.userId);
  const body = JSON.stringify({ round: 0, action: 'discard', operationId: randomUUID() });

  await fixture.forceRollback('update', 'assistant_jobs', async () => {
    const response = await call(owner.browser, id, body);

    await expect(response.json()).resolves.toEqual({ error: 'assistant_unavailable' });

    return response;
  });

  await expectStatus(call(owner.browser, id, body), 204);
});
