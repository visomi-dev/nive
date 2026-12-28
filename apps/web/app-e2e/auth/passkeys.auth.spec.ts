import type { Page, Request } from '@playwright/test';

import { confirmChange } from './support/change-confirmation';
import {
  expect,
  test,
  address,
  password,
  logout,
  expireAuthentication,
  virtualPasskey,
  waitForRequestWindow,
  saveRecoveryWords,
  openVaultSecurity,
  createAccountPasskey,
  signup,
  surfacePath,
} from './support/fixtures';
import { finishColdHouseholdBackup } from './support/household';
import { openPersonal } from './support/ledger';
import { saveShortExpense, saveShortPlan, shortSignup, useDeferredRecoveryFixture } from './support/short-signup';
import {
  button,
  enterEmail,
  enterSignup,
  finishPrfSignup,
  signIn,
  verifyEmail,
  watchSyntheticPrfLeaks,
} from './support/combined-passkey';

const area = { tag: ['@passkeys', '@sign-in', '@sign-up'] };

type RegistrationOptions = { options: { user: { id: string; name: string; displayName: string } } };

async function signInWithoutRename(page: Page) {
  let calls = 0;

  await page.exposeFunction('recordPasskeyRename', () => {
    calls++;
  });

  await page.addInitScript(() => {
    const original = PublicKeyCredential.signalCurrentUserDetails?.bind(PublicKeyCredential);
    const view = window as unknown as { recordPasskeyRename: () => Promise<void> };

    PublicKeyCredential.signalCurrentUserDetails = async (details) => {
      await view.recordPasskeyRename();

      return original?.(details);
    };
  });

  await signIn(page, '/security');

  await expect(page.getByRole('heading', { name: 'Security', exact: true })).toBeVisible();

  expect(calls).toBe(0);
}

test('registers, renames and removes the one account passkey', area, async ({ page, context }) => {
  test.slow();

  const verifyNoPrfLeaks = await watchSyntheticPrfLeaks(page);

  await context.credentials.install();

  const email = address();

  await enterSignup(page);

  let complete!: (value: RegistrationOptions) => void;
  const registration = new Promise<RegistrationOptions>((resolve) => {
    complete = resolve;
  });

  // Retain the response before automatic credential presence can navigate and evict its CDP body.
  await page.route(
    '**/auth/passkeys/combined/registration/options',
    async (route) => {
      const response = await route.fetch();

      const body = await response.json();

      complete(body);

      await route.fulfill({ response });
    },
    { times: 1 },
  );

  await enterEmail(page, email);

  const options = await registration;

  expect(options.options.user).toMatchObject({ name: email, displayName: email });
  expect(Buffer.from(options.options.user.id, 'base64url').toString()).toMatch(/^[a-f0-9-]{36}$/);

  await verifyEmail(page, email);

  await button(page, 'Use a PIN').click();

  await expect(page).toHaveURL('/app/en/welcome');

  await expect(page.getByRole('heading', { name: 'Create a PIN', exact: true })).toBeVisible();

  await button(page, 'Sign out').click();

  await expect(page).toHaveURL(/\/passkey\/sign-in\?/);

  await signInWithoutRename(page);

  await page.getByRole('link', { name: 'Manage passkey', exact: true }).click();

  await expect(page.locator('app-unlock-passkeys time')).toHaveCount(2);

  const name = page.getByLabel('Name', { exact: true });

  await name.fill('Primary synthetic key');

  await button(page, 'Rename passkey').click();

  await expect(page.getByRole('heading', { name: 'Primary synthetic key', exact: true })).toBeVisible();

  await name.fill('Unsaved synthetic name');

  await page.reload();

  await expect(name).toHaveValue('Primary synthetic key');

  await button(page, 'Remove passkey').click();

  await button(page, 'Cancel').click();

  await expect(name).toHaveValue('Primary synthetic key');

  await button(page, 'Remove passkey').click();

  await button(page, 'Remove passkey').last().click();

  await confirmChange(page, { passkey: true, vault: true });

  await expect(page.getByRole('alert')).toContainText('Add another way to sign in before removing this one.');

  await page.goto('/app/en/passkey/sign-in?to=auth&signedOut=1');

  await button(page, 'Sign in').click();

  await expect(page).toHaveURL('/app/en/welcome');

  await page.goto(surfacePath('app', '/app/en/security/password'));

  const newPassword = page.getByLabel('New password', { exact: true });

  await expireAuthentication(email);

  await button(page, 'Add a password').click();

  await expect(page.getByRole('heading', { name: 'Confirm it’s you', exact: true })).toBeFocused();

  await expect(newPassword).toHaveCount(0);

  await confirmChange(page, { passkey: true });

  await expect(page).toHaveURL(surfacePath('app', '/app/en/security/password'));

  await expect(newPassword).toHaveValue('');

  await newPassword.fill(password);

  await button(page, 'Save password').click();

  await expect(page.getByRole('heading', { name: 'Password saved', exact: true })).toBeFocused();

  await waitForRequestWindow();

  await signIn(page, '/vault/passkeys');

  await button(page, 'Remove passkey').click();

  const revoked = page.waitForResponse(
    (response) => response.request().method() === 'DELETE' && response.url().includes('/vault/unlock-passkeys/'),
  );

  await button(page, 'Remove passkey').last().click();

  await confirmChange(page, { passkey: true, vault: true });

  const removal = await revoked;

  expect(removal.status()).toBe(204);

  await verifyNoPrfLeaks();
});

test('sign-in preserves an existing passkey with a historical display name', area, async ({ page }) => {
  const { cdp, credentialIds } = await virtualPasskey(page);
  const legacyLabel = 'Historical synthetic name';

  // Model an older registration's display metadata while keeping the issued user handle and challenge.
  await page.route(
    '**/auth/passkeys/combined/registration/options',
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();

      body.options.user.name = legacyLabel;
      body.options.user.displayName = legacyLabel;

      await route.fulfill({ response, json: body });
    },
    { times: 1 },
  );

  await enterSignup(page);

  const email = address();

  await enterEmail(page, email);

  await verifyEmail(page, email);

  await finishPrfSignup(page);

  const ids = await credentialIds();

  await page.goto('/app/en/vault/passkeys');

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

test('uses one virtual credential and rejects a mismatched assertion', area, async ({ page, baseURL }) => {
  const { cdp, authenticatorId } = await virtualPasskey(page);

  const email = await signup(page);

  await createAccountPasskey(page, email, '/vault');

  const scripts: Request[] = [];
  const vaultOrigin = new URL(baseURL!).origin;
  const observeScript = (request: Request) => scripts.push(request);

  page.on('request', observeScript);

  await page.goto('/app/en/vault');

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();

  await saveRecoveryWords(page);

  await expect(openPersonal(page)).toBeVisible();

  const result = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  const unlock = result.credentials.find(({ rpId }) => rpId === 'www.nive.localhost');

  expect(unlock).toBeDefined();
  expect(result.credentials).toHaveLength(1);

  const account = await openVaultSecurity(page);

  await account.getByRole('button', { name: 'Lock now', exact: true }).click();

  const mismatchedId = Buffer.alloc(32, 42).toString('base64url');

  await substituteCredential(page, '**/unlock-passkeys/authentication/verify', mismatchedId);

  const rejectedUnlock = page.waitForResponse('**/unlock-passkeys/authentication/verify');

  await page.getByRole('button', { name: 'Unlock', exact: true }).click();

  const rejectedUnlockResponse = await rejectedUnlock;

  expect(rejectedUnlockResponse.status()).toBe(400);
  const acceptedUnlock = page.waitForResponse('**/unlock-passkeys/authentication/verify');

  await page.getByRole('button', { name: 'Unlock', exact: true }).click();

  const acceptedUnlockResponse = await acceptedUnlock;

  expect(acceptedUnlockResponse.status()).toBe(204);

  await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeHidden();

  await page.goto('/app/en/vault/passkeys');

  await expect(page.getByRole('heading', { name: 'Passkey', level: 1, exact: true })).toBeVisible();

  await page.getByLabel('Name', { exact: true }).fill('Synthetic vault key');

  await page.getByRole('button', { name: 'Rename passkey', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Synthetic vault key', exact: true })).toBeVisible();

  page.off('request', observeScript);
  const foreignScripts = scripts.filter(
    (request) => request.resourceType() === 'script' && new URL(request.url()).origin !== vaultOrigin,
  );

  expect(foreignScripts).toEqual([]);

  await logout(page);

  await substituteCredential(page, '**/auth/passkeys/combined/authentication/verify', mismatchedId);

  const rejectedSignIn = page.waitForResponse('**/auth/passkeys/combined/authentication/verify');

  await signIn(page, '/vault');

  const rejection = await rejectedSignIn;

  expect(rejection.status()).toBe(400);

  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();

  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  await expect(openPersonal(page)).toBeVisible();

  const afterSignIn = await cdp.send('WebAuthn.getCredentials', { authenticatorId });

  expect(afterSignIn.credentials.map(({ credentialId }) => credentialId)).toEqual([unlock!.credentialId]);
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

      expect(assertions).toHaveLength(0);

      await saveShortExpense(page, journey);

      await expect(page).toHaveURL(`/app/${locale}/home`);
    },
  );
}

for (const { unavailable, simulate, expectedLookups } of [
  {
    unavailable: 'lost on reload',
    simulate: (page: Page) => page.reload(),
    expectedLookups: 0,
  },
  {
    unavailable: 'credential lookup failed',
    simulate: (page: Page, recordLookup: () => void) =>
      page.route('**/api/auth/passkeys/vault-credentials', async (route) => {
        recordLookup();

        await route.abort();
      }),
    expectedLookups: 1,
  },
]) {
  test(`offers manual vault setup if the held passkey is ${unavailable}`, { tag: '@passkeys' }, async ({ page }) => {
    const journey = await shortSignup(page, 'passkey', 'en', false);
    let assertions = 0;
    let lookups = 0;

    journey.keys!.cdp.on('WebAuthn.credentialAsserted', () => assertions++);

    await simulate(page, () => lookups++);

    await button(page, journey.copy.submitPlan).click();

    await expect(page.getByRole('heading', { name: 'Create your vault', exact: true })).toBeVisible();

    await expect(button(page, 'Use fingerprint or face')).toBeEnabled();

    await expect(button(page, 'Use a PIN')).toHaveClass(/workspace-row/);

    await expect(page.locator('[data-vault-recovery-words]')).toHaveCount(0);

    expect(assertions).toBe(0);
    expect(lookups).toBe(expectedLookups);
  });
}

test('protects the only passkey of an unbacked personal vault', { tag: '@passkeys' }, async ({ page }) => {
  await useDeferredRecoveryFixture(page);

  const journey = await shortSignup(page, 'passkey', 'en', false);

  await saveShortPlan(page, journey);

  await page.goto('/app/en/vault/passkeys');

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
