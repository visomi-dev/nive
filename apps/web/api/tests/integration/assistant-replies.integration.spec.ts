import { randomUUID } from 'node:crypto';

import { assistantSchema } from '@visomi-stack/backend-db';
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

function call(browser: Browser, jobId: string, body?: unknown, headers?: Record<string, string>) {
  return fetch(new URL(`/assistant/jobs/${jobId}${body === undefined ? '' : '/reply'}`, fixture.origin), {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      cookie: browser.cookie,
      origin: fixture.origin,
      'x-csrf-token': browser.csrf,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: JSON.stringify(body),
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
  const body = { round: 0, action: 'discard', operationId: randomUUID() };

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

  await reply(call(anonymous, id, body), 401, 'authentication_required');

  await reply(call(owner.browser, id, body, { 'x-csrf-token': 'incorrect' }), 403, 'csrf_invalid');

  await reply(call(owner.browser, id, { ...body, jobId: other }), 400, 'request_invalid');

  await reply(call(owner.browser, id, { ...body, request: 'Change the first synthetic line' }), 400, 'request_invalid');

  await expectStatus(call(owner.browser, id, body), 204);

  await expectStatus(call(owner.browser, id, body), 204);

  const updated = await call(owner.browser, id);
  const untouched = await call(owner.browser, other);

  await expect(updated.json()).resolves.toMatchObject({ state: 'queued', round: 1 });

  await expect(untouched.json()).resolves.toMatchObject({ state: 'ready', round: 0 });
});
