import { readMailCode } from '@visomi-stack/dev-testing';

import { button, inspectCredential } from './support/combined-passkey';
import { expect, signup, test, virtualPasskey } from './support/fixtures';

test(
  'creates one vault-origin passkey after a fresh email code',
  { tag: '@passkeys' },
  async ({ page, browserName }) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Requires Chromium's virtual authenticator.
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');

    const email = await signup(page);
    const { credentialIds } = await virtualPasskey(page);

    await page.goto('/app/en/vault/passkeys/create');

    const started = page.waitForResponse('**/auth/passkeys/change/start');

    await button(page, 'Confirm it’s you').click();

    await expect(started.then((response) => response.ok())).resolves.toBe(true);

    const code = await readMailCode(email);

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    const verified = page.waitForResponse('**/auth/passkeys/change/registration/verify');

    await button(page, 'Verify').click();

    const result = await verified;

    expect(result.status()).toBe(201);
    inspectCredential(result.request(), true);

    await expect(page).toHaveURL('/app/en/vault/passkeys');

    await expect(credentialIds()).resolves.toHaveLength(1);
  },
);
