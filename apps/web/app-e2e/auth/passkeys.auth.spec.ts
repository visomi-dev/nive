import type { Page, Request } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  expect,
  test,
  address,
  password,
  logout,
  expireAuthentication,
  passkeySignup,
  virtualPasskey,
  continueAfterSignup,
  saveRecoveryWords,
  openVaultSecurity,
  surfaceURL,
  surfacePath,
} from './support/fixtures';
import { finishColdHouseholdBackup } from './support/household';
import { openPersonal } from './support/ledger';
import { saveShortExpense, saveShortPlan, shortSignup, useDeferredRecoveryFixture } from './support/short-signup';
import { watchSyntheticPrfLeaks } from './support/combined-passkey';
import { pinSignInOnlyProviders } from './support/sign-in-providers';

const area = { tag: ['@passkeys', '@sign-in', '@sign-up'] };

type RegistrationOptions = { options: { user: { id: string; name: string; displayName: string } } };

async function signInWithoutRename(page: Page) {
  let calls = 0;

  await page.exposeFunction('recordPasskeyRename', () => {
    calls++;
  });

  await page.evaluate(() => {
    const original = PublicKeyCredential.signalCurrentUserDetails.bind(PublicKeyCredential);
    const view = window as unknown as { recordPasskeyRename: () => Promise<void> };

    PublicKeyCredential.signalCurrentUserDetails = async (details) => {
      await view.recordPasskeyRename();

      return original(details);
    };
  });

  await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();

  await expect(page.getByRole('heading', { name: /^(Vaults|Personal vault)$/ })).toBeVisible();

  expect(calls).toBe(0);
}

test('registers and authenticates a real virtual passkey through the browser', area, async ({ page }) => {
  const verifyNoPrfLeaks = await watchSyntheticPrfLeaks(page, 3);
  const cdp = await page.context().newCDPSession(page);

  await cdp.send('WebAuthn.enable');

  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  const email = address();

  await page.goto(surfacePath('auth', '/en/auth/sign-up'));

  await page.getByLabel('Email address', { exact: true }).fill(email);

  let complete!: (value: RegistrationOptions) => void;
  const registration = new Promise<RegistrationOptions>((resolve) => {
    complete = resolve;
  });

  // Retain the real response before automatic credential presence can navigate and evict its CDP body.
  await page.route(
    '**/auth/passkeys/registration/options',
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();

      complete(body);

      await route.fulfill({ response });
    },
    { times: 1 },
  );

  await page.getByRole('button', { name: 'Create with fingerprint or face', exact: true }).click();

  const options = await registration;

  expect(options.options.user).toMatchObject({ name: email, displayName: email });
  expect(Buffer.from(options.options.user.id, 'base64url').toString()).toMatch(/^[a-f0-9-]{36}$/);

  await expect(page.getByRole('heading', { name: 'Check your email', exact: true })).toBeVisible();

  const code = await readMailCode(email);

  await page.getByLabel('Verification code', { exact: true }).fill(code);

  await page.getByRole('button', { name: 'Not now', exact: true }).click();

  await continueAfterSignup(page);

  await pinSignInOnlyProviders(page);

  await logout(page);

  await signInWithoutRename(page);

  await page.goto(surfacePath('app', '/en/security/passkeys'));

  await expect(page.getByRole('heading', { name: 'Device-bound passkey', exact: true })).toBeVisible();

  await expect(page.locator('app-manage-passkeys time')).toHaveCount(2);

  await page.getByRole('button', { name: 'Rename', exact: true }).click();

  await page.getByLabel('Passkey name', { exact: true }).fill('Primary synthetic key');

  await page.getByRole('button', { name: 'Save', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Primary synthetic key', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Rename', exact: true }).click();

  await page.getByLabel('Passkey name', { exact: true }).fill('Cancelled synthetic name');

  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  await page.reload();

  await expect(page.getByRole('heading', { name: 'Primary synthetic key', exact: true })).toBeVisible();

  await expect(page.getByLabel('Passkey name', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Remove', exact: true }).click();

  await page.getByRole('button', { name: 'Confirm removal', exact: true }).click();

  await expect(page.getByRole('alert')).toContainText('Keep a working sign-in method');

  await expireAuthentication(email);

  await page.goto(surfacePath('app', '/en/security/password'));

  await page.getByLabel('New password', { exact: true }).fill(password);

  await page.getByRole('button', { name: 'Save password', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Confirm your identity', exact: true })).toBeFocused();

  await expect(page.getByLabel('New password', { exact: true })).toHaveCount(0);

  await page.getByRole('link', { name: 'Confirm it’s you', exact: true }).click();

  await page.getByRole('button', { name: 'Confirm with a passkey', exact: true }).click();

  await page.getByLabel('New password', { exact: true }).fill(password);

  await page.getByRole('button', { name: 'Save password', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Password saved', exact: true })).toBeFocused();

  await expect(page.getByLabel('New password', { exact: true })).toHaveCount(0);

  await page.goto(surfacePath('app', '/en/security/passkeys'));

  await page.getByRole('button', { name: 'Remove', exact: true }).click();

  await page.getByRole('button', { name: 'Confirm removal', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Sign-in options', exact: true })).toBeVisible();

  await verifyNoPrfLeaks();

  await cdp.detach();
});

test('sign-in preserves an existing passkey with a historical display name', area, async ({ page }) => {
  const { cdp, credentialIds } = await virtualPasskey(page);
  const legacyLabel = 'Historical synthetic name';

  // Model an older registration's display metadata while keeping the issued user handle and challenge.
  await page.route(
    '**/auth/passkeys/registration/options',
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();

      body.options.user.name = legacyLabel;
      body.options.user.displayName = legacyLabel;

      await route.fulfill({ response, json: body });
    },
    { times: 1 },
  );

  await passkeySignup(page);

  const ids = await credentialIds();

  await pinSignInOnlyProviders(page);

  await logout(page);

  let assertions = 0;
  let renames = 0;

  cdp.on('WebAuthn.credentialAsserted', () => assertions++);
  cdp.on('WebAuthn.credentialUpdated', ({ credential }) => {
    if (credential.userName !== legacyLabel || credential.userDisplayName !== legacyLabel) {
      renames++;
    }
  });

  await signInWithoutRename(page);

  expect(assertions).toBe(1);
  expect(renames).toBe(0);
  const remaining = await credentialIds();

  expect(remaining).toEqual(ids);

  await cdp.detach();
});

test('uses separate virtual sign-in and vault unlock credentials', area, async ({ page, baseURL }) => {
  const { cdp, authenticatorId } = await virtualPasskey(page);

  await passkeySignup(page);

  const signIn = await cdp.send('WebAuthn.getCredentials', { authenticatorId });

  expect(signIn.credentials.map(({ rpId }) => rpId)).toEqual(['nive.localhost']);

  const scripts: Request[] = [];
  const vaultOrigin = new URL(baseURL!).origin;
  const observeScript = (request: Request) => scripts.push(request);

  page.on('request', observeScript);

  await page.goto('/en/vault');

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();

  await saveRecoveryWords(page);

  await expect(openPersonal(page)).toBeVisible();

  const result = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  const unlock = result.credentials.find(({ rpId }) => rpId === 'vault.nive.localhost');

  expect(unlock).toBeDefined();
  expect(result.credentials).toHaveLength(2);

  const account = await openVaultSecurity(page);

  await account.getByRole('button', { name: 'Lock now', exact: true }).click();

  const signInId = Buffer.from(signIn.credentials[0].credentialId, 'base64').toString('base64url');

  await substituteCredential(page, '**/unlock-passkeys/authentication/verify', signInId);

  const rejectedUnlock = page.waitForResponse('**/unlock-passkeys/authentication/verify');

  await page.getByRole('button', { name: 'Unlock', exact: true }).click();

  const rejectedUnlockResponse = await rejectedUnlock;

  expect(rejectedUnlockResponse.status()).toBe(400);
  const acceptedUnlock = page.waitForResponse('**/unlock-passkeys/authentication/verify');

  await page.getByRole('button', { name: 'Unlock', exact: true }).click();

  const acceptedUnlockResponse = await acceptedUnlock;

  expect(acceptedUnlockResponse.status()).toBe(204);

  await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeHidden();

  await page.goto('/en/vault/passkeys');

  await expect(page.getByRole('heading', { name: 'Vault passkey', exact: true })).toBeVisible();

  await page.getByLabel('Name', { exact: true }).fill('Synthetic vault key');

  await page.getByRole('button', { name: 'Rename passkey', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Synthetic vault key', exact: true })).toBeVisible();

  page.off('request', observeScript);
  const foreignScripts = scripts.filter(
    (request) => request.resourceType() === 'script' && new URL(request.url()).origin !== vaultOrigin,
  );

  expect(foreignScripts).toEqual([]);

  await pinSignInOnlyProviders(page);

  await logout(page);

  await page.goto(surfaceURL(baseURL!, 'auth', '/en/auth/sign-in'));

  await substituteCredential(
    page,
    '**/auth/passkeys/authentication/verify',
    Buffer.from(unlock!.credentialId, 'base64').toString('base64url'),
  );

  const rejectedSignIn = page.waitForResponse('**/auth/passkeys/authentication/verify');

  await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();

  const rejectedSignInResponse = await rejectedSignIn;

  expect(rejectedSignInResponse.status()).toBe(400);

  await expect(page.getByRole('heading', { name: 'Sign-in options', exact: true })).toBeVisible();
});

async function substituteCredential(page: Page, path: string, id: string): Promise<void> {
  await page.route(
    path,
    async (route) => {
      const body = route.request().postDataJSON();

      await route.continue({ postData: { ...body, response: { ...body.response, id, rawId: id } } });
    },
    { times: 1 },
  );
}

for (const locale of ['en', 'es'] as const) {
  test(
    `finishes the short passkey sign-up with recovery before Home in ${locale}`,
    { tag: '@passkeys' },
    async ({ page }) => {
      const journey = await shortSignup(page, 'passkey', locale);

      const assertions: string[] = [];

      journey.keys!.cdp.on('WebAuthn.credentialAsserted', ({ credential }) => assertions.push(credential.credentialId));

      await saveShortPlan(page, journey);

      expect(assertions).toHaveLength(1);

      await saveShortExpense(page, journey);

      await expect(page).toHaveURL(`/${locale}/home`);
    },
  );
}

test('protects the only passkey of an unbacked personal vault', { tag: '@passkeys' }, async ({ page }) => {
  await useDeferredRecoveryFixture(page);

  const journey = await shortSignup(page, 'passkey', 'en', false);

  await saveShortPlan(page, journey);

  await page.goto('/en/vault/passkeys');

  await page.getByRole('button', { name: 'Remove passkey', exact: true }).click();

  await expect(page.getByText('Save your 12 words before removing this passkey.', { exact: true })).toBeVisible();

  await expect(page.getByRole('button', { name: 'Remove passkey', exact: true })).toHaveCount(0);

  await expect(page.getByRole('link', { name: 'Save your 12 words', exact: true })).toHaveAttribute(
    'href',
    /\/vault\/words#vault=/,
  );
});

test(
  'finishes deferred Personal and cold Household backup with a passkey from Home',
  { tag: '@passkeys' },
  async ({ page }) => {
    test.setTimeout(180_000);

    await finishColdHouseholdBackup(page, 'passkey');

    await expect(page.getByText('Your Personal and Household backups are ready.', { exact: true })).toBeVisible();

    await expect(page.getByText('Your vault backup is ready to use.', { exact: true })).toHaveCount(0);
  },
);
