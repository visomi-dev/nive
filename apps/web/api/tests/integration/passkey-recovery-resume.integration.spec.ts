import { authenticator } from '@visomi-stack/dev-testing';
import { expect, it } from 'vitest';

import {
  account,
  appOrigin,
  browser,
  config,
  origin,
  prove,
  recovery,
  replacement,
  stage,
} from './support/passkey-recovery';

const path = `/auth${recovery.resume.path}`;
const headers = { 'x-passkey-recovery': 'resume', 'x-csrf-token': '' };

it('restores only the bound replacement and renews a staged assertion without extending the grant', async () => {
  const previous = await account();
  const client = await browser();

  await expect(client.call('POST', path, undefined, headers)).resolves.toMatchObject({ status: 204 });

  const { operationId } = await prove(client, previous);
  const { cookie, csrf } = client;

  await expect(client.call('POST', path)).resolves.toMatchObject({
    status: 403,
    body: { error: 'csrf_invalid' },
  });

  await expect(client.call('GET', path, undefined, headers)).resolves.toMatchObject({ status: 403 });

  await expect(client.call('GET', '/auth/session')).resolves.toMatchObject({ status: 403 });

  await expect(client.call('POST', path, undefined, { ...headers, origin: appOrigin })).resolves.toMatchObject({
    status: 403,
  });

  await expect(
    client.call('POST', path, undefined, { ...headers, host: new URL(appOrigin).host }),
  ).resolves.toMatchObject({ status: 403 });

  await expect(client.call('POST', path, { operationId }, headers)).resolves.toMatchObject({ status: 400 });

  const resumed = await client.call('POST', path, undefined, headers);

  expect(resumed).toEqual({ status: 200, body: { operationId, expiresAt: expect.any(String), csrfToken: csrf } });
  expect(client.cookie).toBe(cookie);
  const candidate = authenticator();
  const initialCommit = await stage(client, operationId, previous, candidate);
  const renewed = await client.call('POST', path, undefined, headers);
  const { assertion } = renewed.body;

  expect(renewed).toEqual({ ...resumed, body: { ...resumed.body, assertion: expect.any(Object) } });
  expect(assertion.challengeId).not.toBe(initialCommit.challengeId);
  expect(Date.parse(assertion.expiresAt)).toBeLessThanOrEqual(Date.parse(renewed.body.expiresAt));
  const commit = {
    operationId,
    challengeId: assertion.challengeId,
    response: candidate.authenticate(assertion.options.challenge, origin, config.vaultRpId, { userId: previous.id }),
  };

  await expect(client.post(replacement.commit.path, commit)).resolves.toMatchObject({
    status: 200,
    body: { access: 'full', method: 'passkey' },
  });

  await expect(client.call('POST', path, undefined, headers)).resolves.toMatchObject({ status: 204 });
});
