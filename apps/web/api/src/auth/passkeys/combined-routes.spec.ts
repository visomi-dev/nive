import { HttpError } from '@visomi-stack/web-backend-shared';
import { describe, expect, it } from 'vitest';

import { challengeId, routerFixture, user } from '../../../tests/support/auth-router';
import { authConfig } from '../shared/config';

const routes = (singlePasskeySignup: 'off' | 'on') =>
  routerFixture(
    authConfig({
      origin: 'https://vault.example.test',
      authOrigin: 'https://auth.example.test',
      rpId: 'example.test',
      singlePasskeySignup,
      secret: 'synthetic-session-secret-with-32-bytes',
    }),
  );

describe('combined registration resumption and step-up routes', () => {
  const path = '/passkeys/combined';

  it('only offers a restart when the pending combined enrollment never committed', async () => {
    const fixture = routes('on');
    const verify = `${path}/registration/verify`;
    const response = {
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key',
      response: { clientDataJSON: 'Ag', attestationObject: 'Aw' },
    };
    const stale = new HttpError(400, 'challenge_invalid');

    fixture.passkeys.register.mockRejectedValueOnce(stale);

    await expect(fixture.dispatch('POST', verify, { challengeId, response })).resolves.toMatchObject({
      body: { error: 'challenge_invalid' },
    });

    expect(fixture.passkeys.hasCombinedRegistration).not.toHaveBeenCalled();

    for (const [failure, expected] of [
      [new Error('synthetic'), 'authentication_unavailable'],
      [new HttpError(400, 'passkey_invalid'), 'passkey_invalid'],
      [stale, 'registration_uncommitted'],
    ] as const) {
      fixture.passkeys.register.mockRejectedValueOnce(failure);

      await expect(fixture.dispatch('POST', verify, { challengeId, response, resume: true })).resolves.toMatchObject({
        body: { error: expected },
      });
    }

    fixture.passkeys.hasCombinedRegistration.mockResolvedValueOnce(true);
    fixture.passkeys.register.mockRejectedValueOnce(stale);

    await expect(fixture.dispatch('POST', verify, { challengeId, response, resume: true })).resolves.toMatchObject({
      body: { error: 'challenge_invalid' },
    });
  });

  it('wires combined step-up intent through assertion options and verification', async () => {
    const fixture = routes('off');
    const start = await fixture.dispatch('POST', '/handoff/step-up', { target: 'vault' }, { user });

    expect(start.body).toEqual({ intent: 'synthetic-intent' });

    const { intent } = start.body as { intent: string };
    const credentialId = 'AQ';
    const options = `${path}/authentication/options`;

    await expect(fixture.dispatch('POST', options, { credentialId })).resolves.toMatchObject({ status: 200 });

    expect(fixture.passkeys.authenticationOptions).toHaveBeenLastCalledWith('synthetic-session', 'combined', {
      credentialId,
      subjectId: undefined,
    });

    await expect(fixture.dispatch('POST', options, { intent })).resolves.toMatchObject({ status: 200 });

    expect(fixture.passkeys.authenticationOptions).toHaveBeenLastCalledWith('synthetic-session', 'combined', {
      credentialId: undefined,
      subjectId: user.id,
    });

    const response = {
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key',
      response: { clientDataJSON: 'Ag', authenticatorData: 'Aw', signature: 'BA' },
    };

    await expect(
      fixture.dispatch('POST', `${path}/authentication/verify`, { challengeId, response, intent }),
    ).resolves.toMatchObject({ status: 200 });

    expect(fixture.handoff.requireStepUp).toHaveBeenCalledWith(intent, user);
  });
});
