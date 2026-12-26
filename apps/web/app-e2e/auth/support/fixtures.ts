import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { expect, test as base, type Locator, type Page, type TestInfo } from '@playwright/test';
import { Pool } from 'pg';
import { readMailCode } from '@visomi-stack/dev-testing';

import { captureBrowserFailures, remainingVaultCooldown } from './capture-browser-failures';
import { authFixtureSessionSecret } from './auth-fixture-config';
import type { RuntimeFactory } from './runtime';

import { browserConsentKey, type BrowserActivity } from '@visomi-stack/web-shared-observability';

export { expect } from '@playwright/test';

export const password = 'Synthetic private password 42!';
const clientsByTest = new WeakMap<TestInfo, string[]>();
const emailsByTest = new WeakMap<TestInfo, Set<string>>();
let clientSequence = 0;

// Give each synthetic client its own /56 because the SSR limiter groups IPv6 addresses.
export function authClientHeaders(): Record<string, string> {
  const info = test.info();
  const worker = (info.workerIndex * 256).toString(16);
  const client = (++clientSequence).toString(16);
  const clientAddress = `2001:db8:${client}:${worker}::1`;
  const clients = clientsByTest.get(info) ?? [];

  clients.push(clientAddress);
  clientsByTest.set(info, clients);

  return { 'x-forwarded-for': clientAddress };
}

export function surfaceURL(baseURL: string, surface: 'auth' | 'app' | 'vault' | 'site' | 'apex', path: string): string {
  const origin = new URL(baseURL);

  origin.hostname = {
    auth: 'auth.nive.localhost',
    app: 'app.nive.localhost',
    vault: 'vault.nive.localhost',
    site: 'www.nive.localhost',
    apex: 'nive.localhost',
  }[surface];

  return new URL(path, origin).href;
}

export function surfacePath(surface: 'auth' | 'app' | 'vault' | 'site', path: string): string {
  return surfaceURL(test.info().project.use.baseURL!, surface, path);
}

export async function expectNoVaultFrame(page: Page): Promise<void> {
  await expect(page.locator('app-sidebar, nav[appUI="navbar"], app-vault-sync-indicator')).toHaveCount(0);
}

export async function expectLockedHome(page: Page): Promise<void> {
  await expect(page).toHaveURL(surfacePath('vault', '/en/home'));

  await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible();

  await expectNoVaultFrame(page);
}

export function address(): string {
  const email = `${randomUUID()}@example.test`;

  rememberAccount(email);

  return email;
}

function rememberAccount(email: string): void {
  const info = test.info();
  const emails = emailsByTest.get(info) ?? new Set<string>();

  emails.add(email.toLowerCase());
  emailsByTest.set(info, emails);
}

export async function clickDuring(control: Locator, finish: () => Promise<void>): Promise<void> {
  const { mouse } = control.page();

  await control.hover();

  await mouse.down();

  try {
    await finish();
  } finally {
    await mouse.up();
  }
}

export async function expectOneTimeCode(input: Locator, inputMode: 'numeric' | 'text' = 'numeric'): Promise<void> {
  await expect(input).toHaveJSProperty('type', 'text');

  await expect(input).toHaveAttribute('autocomplete', 'one-time-code');

  await expect(input).toHaveAttribute('inputmode', inputMode);

  await expect(input).toHaveAttribute('id', /\S/);

  await expect(input).toHaveAttribute('name', /\S/);

  await expect(input).not.toHaveAttribute('maxlength');

  await expect(input).not.toHaveAttribute('pattern');

  const hasForm = await input.evaluate((control: HTMLInputElement) => control.form instanceof HTMLFormElement);

  expect(hasForm).toBe(true);

  const field = input.page().locator('app-field').filter({ has: input });

  await expect(field.locator('input')).toHaveCount(1);
}

export async function completeAuthRequest(
  page: Page,
  endpoint: 'password/sign-up' | 'password/sign-in' | 'password/verify' | 'email/verify',
  perform: () => Promise<void>,
): Promise<void> {
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) => candidate.request().method() === 'POST' && candidate.url().endsWith(`/auth/${endpoint}`),
    ),
    perform(),
  ]);

  expect(response.ok(), `${endpoint} returned HTTP ${response.status()}`).toBe(true);

  if (endpoint === 'password/sign-up') {
    expect(response.status()).toBe(201);
  }
}

export async function requestPairingWithPin(page: Page): Promise<void> {
  await waitForRequestWindow(26);

  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.request().method() === 'POST' && /\/devices\/pairing\/[^/]+\/code$/.test(candidate.url()),
    ),
    page.getByRole('button', { name: 'Request to link with a PIN', exact: true }).click(),
  ]);

  expect(response.ok(), `Pairing code exchange returned HTTP ${response.status()}`).toBe(true);
}

async function isolatedPool(): Promise<Pool> {
  const directory = process.env['E2E_TELEMETRY_DIR']!;
  const result1 = await readFile(join(directory, 'database.json'), 'utf8');
  const value = JSON.parse(result1) as { url: string };
  const url = new URL(value.url);

  if (url.hostname !== '127.0.0.1' || url.pathname !== '/visomi_auth_test' || url.username !== 'visomi_test') {
    throw new Error('isolated_database_required');
  }

  return new Pool({ connectionString: url.toString() });
}

export async function setAccountRole(email: string, role: 'user' | 'admin'): Promise<void> {
  const pool = await isolatedPool();

  try {
    const result = await pool.query(
      'UPDATE auth_users SET role = $1 WHERE email = $2 AND email_verified_at IS NOT NULL',
      [role, email],
    );

    expect(result.rowCount).toBe(1);
  } finally {
    await pool.end();
  }
}

export async function expireVaultPairing(requestId: string): Promise<void> {
  const pool = await isolatedPool();

  try {
    const result = await pool.query(
      'UPDATE vault_key_challenges SET expires_at = now() WHERE id = $1 AND consumed_at IS NULL',
      [requestId],
    );

    expect(result.rowCount).toBe(1);
  } finally {
    await pool.end();
  }
}

export async function expireEmailVerification(email: string): Promise<void> {
  const pool = await isolatedPool();

  try {
    const result = await pool.query(
      "UPDATE auth_flows SET expires_at = now() - interval '1 second' WHERE email = $1 AND purpose = 'email_verify' AND consumed_at IS NULL",
      [email],
    );

    expect(result.rowCount).toBe(1);
  } finally {
    await pool.end();
  }
}

export async function expireAuthentication(email: string): Promise<void> {
  const pool = await isolatedPool();

  try {
    const result = await pool.query(
      "UPDATE auth_sessions SET sess = jsonb_set(sess, '{passport,user,authenticatedAt}', to_jsonb($1::bigint)) WHERE sess->'passport'->'user'->>'id' = (SELECT id::text FROM auth_users WHERE email = $2) AND revoked_at IS NULL",
      [Date.now() - 600000, email],
    );

    expect(result.rowCount).toBe(1);
  } finally {
    await pool.end();
  }
}

export async function saveRecoveryWords(page: Page): Promise<string> {
  const words = page.locator('[data-vault-recovery-words] li');

  await expect(words).toHaveCount(12, { timeout: 20_000 });

  const text = await words.allTextContents();
  const phrase = text.map((word) => word.trim()).join(' ');
  const confirm = page.getByRole('button', { name: 'Confirm vault backup', exact: true });

  await expect(confirm).toBeDisabled();

  await page.getByRole('checkbox', { name: 'I saved all 12 words', exact: true }).check();

  await confirm.click();

  return phrase;
}

export async function chooseRecoveryPin(page: Page): Promise<void> {
  const alternative = page.getByRole('button', { name: 'Use a PIN', exact: true });
  const pin = page.getByLabel('Your PIN', { exact: true });

  await expect(alternative.or(pin)).toBeVisible();

  const canChoosePin = await alternative.isVisible();

  if (canChoosePin) {
    await alternative.click();
  }

  await expect(pin).toBeVisible();
}

export async function startVaultRecovery(page: Page) {
  await page.getByRole('button', { name: 'Recover your vault', exact: true }).click();

  await expect(page.getByLabel('Your 12 words', { exact: true })).toBeVisible();
}

export function vaultUnlockUrl(workspace: string | URL): string {
  const url = new URL(workspace);

  url.pathname = url.pathname.replace(/\/vault$/, '/vault/unlock');

  return url.href;
}

export async function ageDeferredBootstrap(email: string): Promise<void> {
  const pool = await isolatedPool();

  try {
    const result = await pool.query(
      `UPDATE vault_key_membership AS membership
       SET approved_at = now() - interval '7 days'
       FROM vault_key_scopes AS vault
       WHERE vault.tenant_id = membership.tenant_id AND vault.scope_id = membership.scope_id
         AND vault.domain = membership.domain AND vault.deferred_recovery
         AND membership.epoch = 1
         AND membership.record->'payload'->>'ownerId' = (SELECT id::text FROM auth_users WHERE email = $1)`,
      [email],
    );

    expect(result.rowCount).toBe(1);
  } finally {
    await pool.end();
  }
}

export async function expireSession(email: string): Promise<void> {
  const pool = await isolatedPool();

  try {
    const result = await pool.query(
      "UPDATE auth_sessions SET expire = now() - interval '1 second' WHERE sess->'passport'->'user'->>'id' = (SELECT id::text FROM auth_users WHERE email = $1) AND revoked_at IS NULL AND expire > now()",
      [email],
    );

    expect(result.rowCount).toBe(1);
  } finally {
    await pool.end();
  }
}

export async function passkeySignup(page: Page, email = address()): Promise<string> {
  await verifyPasskeySignup(page, email);

  await page.getByRole('button', { name: 'Not now', exact: true }).click();

  await continueAfterSignup(page);

  return email;
}

export async function verifyPasskeySignup(page: Page, email = address()): Promise<string> {
  rememberAccount(email);

  await page.goto(surfacePath('auth', '/en/auth/sign-up'));

  await page.getByLabel('Email address', { exact: true }).fill(email);

  await page.getByRole('button', { name: 'Create with fingerprint or face', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Check your email', exact: true })).toBeVisible({ timeout: 15000 });

  const code = await readMailCode(email);

  await completeAuthRequest(page, 'email/verify', () =>
    page.getByLabel('Verification code', { exact: true }).fill(code),
  );

  await expect(page).toHaveURL(surfacePath('vault', '/en/vault/onboarding'));

  return email;
}

export async function addSignInPasskey(page: Page): Promise<void> {
  const manage = surfacePath('app', '/en/security/passkeys');

  await page.goto(surfacePath('auth', '/en/auth/passkeys/enroll?returnTo=%2Fsecurity%2Fpasskeys'));

  const [registration] = await Promise.all([
    page.waitForResponse('**/auth/passkeys/registration/verify'),
    page.getByRole('button', { name: 'Add a passkey', exact: true }).click(),
  ]);

  expect(registration.status()).toBe(201);

  await expect(page).toHaveURL(manage);

  await expect(page.getByRole('button', { name: 'Rename', exact: true }).first()).toBeVisible();
}

export async function enrollVaultPasskey(page: Page, url: string): Promise<void> {
  // Seed an existing device passkey for journeys that exercise reusing one during pairing or recovery.
  await page.goto(url);

  await page.waitForURL(surfacePath('vault', url));

  const result = await page.evaluate(async () => {
    const session = await fetch('/api/auth/session');
    const { csrfToken }: { csrfToken: string } = await session.json();
    const endpoint = '/api/vault/unlock-passkeys/registration';
    const post = (path: string, body: unknown) =>
      fetch(`${endpoint}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
        body: JSON.stringify(body),
      });
    const pending = await post('options', {});

    if (!pending.ok) {
      throw new Error(`Vault registration options failed with ${pending.status}`);
    }

    const registration: {
      challengeId: string;
      options: Parameters<typeof PublicKeyCredential.parseCreationOptionsFromJSON>[0];
    } = await pending.json();
    const { challengeId, options } = registration;
    const credential = await navigator.credentials.create({
      publicKey: { ...PublicKeyCredential.parseCreationOptionsFromJSON(options), extensions: { prf: {} } },
    });

    if (!(credential instanceof PublicKeyCredential) || credential.getClientExtensionResults().prf?.enabled !== true) {
      throw new Error('The virtual authenticator must create a PRF-enabled credential');
    }

    const encodeBase64 = window.btoa.bind(window);
    const encode = (bytes: ArrayBuffer) =>
      encodeBase64(String.fromCharCode(...new Uint8Array(bytes)))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '');
    const response = credential.response as AuthenticatorAttestationResponse;
    const verified = await post('verify', {
      challengeId,
      response: {
        id: credential.id,
        rawId: encode(credential.rawId),
        type: 'public-key',
        response: {
          clientDataJSON: encode(response.clientDataJSON),
          attestationObject: encode(response.attestationObject),
          transports: response.getTransports(),
        },
      },
    });

    return { status: verified.status, rpId: options.rp.id };
  });

  expect(result).toEqual({ status: 201, rpId: 'vault.nive.localhost' });
}

export async function virtualPasskey(page: Page, hasPrf = true) {
  const cdp = await page.context().newCDPSession(page);

  await cdp.send('WebAuthn.enable');

  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
      hasPrf,
    },
  });

  const credentialIds = async (rpId?: string) => {
    const result = await cdp.send('WebAuthn.getCredentials', { authenticatorId });

    return result.credentials
      .filter((credential) => !rpId || credential.rpId === rpId)
      .map(({ credentialId }) => credentialId);
  };

  return { cdp, authenticatorId, credentialIds };
}

/** Reserve ordinary vault traffic for the next phase across the account's clients. */
export async function waitForRequestWindow(vaultRequests?: number): Promise<void> {
  const requests = vaultRequests ?? 37;
  const info = test.info();

  if (!Number.isInteger(requests) || requests < 1 || requests > 60) {
    throw new Error('invalid_request_window_budget');
  }

  // Limit the lookup to the synthetic addresses and accounts created by this test.
  const addresses = vaultRequests === undefined ? (clientsByTest.get(info) ?? []) : [];
  const keys = addresses.flatMap((clientAddress) =>
    ['', 'vault:'].map((prefix) =>
      createHmac('sha256', authFixtureSessionSecret).update(prefix).update(clientAddress).digest('hex'),
    ),
  );
  const pool = await isolatedPool();

  try {
    const accounts = await pool.query<{ id: string }>('SELECT id FROM auth_users WHERE email = ANY($1::text[])', [
      [...(emailsByTest.get(info) ?? [])],
    ]);

    for (const { id } of accounts.rows) {
      const digest = createHmac('sha256', authFixtureSessionSecret).update('vault-account:').update(id).digest('hex');

      keys.push(`vault-account:${digest}`);
    }

    for (;;) {
      const result = await pool.query<{ remaining: number }>(
        `SELECT COALESCE(CEIL(EXTRACT(EPOCH FROM (max(expires_at) - now())) * 1000), 0)::int AS remaining
         FROM auth_rate_limits WHERE key = ANY($1::text[]) AND attempts > 60 - $2::int
           AND expires_at BETWEEN now() AND now() + interval '1 minute'`,
        [keys, requests],
      );
      const remaining = Math.max(result.rows[0].remaining, remainingVaultCooldown(info));

      if (remaining === 0) {
        break;
      }

      await delay(remaining);
    }
  } finally {
    await pool.end();
  }
}

export async function verifyPasswordSignup(page: Page, email = address()): Promise<string> {
  rememberAccount(email);

  await page.goto(surfacePath('auth', '/en/auth/sign-up/password'));

  await page.getByLabel('Email address', { exact: true }).fill(email);

  await page.getByLabel('Password', { exact: true }).fill(password);

  await completeAuthRequest(page, 'password/sign-up', () =>
    page.getByRole('button', { name: 'Create an account', exact: true }).press('Enter'),
  );

  await expect(page.getByRole('heading', { name: 'Check your email', exact: true })).toBeVisible();

  const code = await readMailCode(email);

  await completeAuthRequest(page, 'email/verify', () =>
    page.getByLabel('Verification code', { exact: true }).fill(code),
  );

  return email;
}

export async function register(page: Page, email = address()): Promise<string> {
  await verifyPasswordSignup(page, email);

  await continueAfterSignup(page);

  return email;
}

export { register as signup };

export async function continueAfterSignup(page: Page, navigation?: { timeout: number }): Promise<void> {
  await expect(page).toHaveURL('/en/welcome', navigation);

  await expect(page.getByRole('heading', { name: /^(Your plan|Create your vault|Create a PIN)$/ })).toBeVisible();
}

export async function openMenu(page: Page): Promise<Locator> {
  const menu = page
    .getByRole('navigation', { name: /^(Primary navigation|Navegación principal)$/ })
    .getByRole('link', { name: /^(Menu|Menú)$/ });

  await menu.click();

  const main = page.getByRole('main');

  await expect(main.getByRole('heading', { name: /^(Menu|Menú)$/, level: 1 })).toBeVisible();

  return main;
}

export async function openVaultSecurity(page: Page): Promise<Locator> {
  const menu = await openMenu(page);

  await menu.getByRole('link', { name: /^(Security|Seguridad)$/ }).click();

  return page.getByRole('main');
}

export async function openAccount(page: Page): Promise<Locator> {
  if (new URL(page.url()).hostname === 'app.nive.localhost') {
    return page.getByRole('navigation', { name: /^(Primary navigation|Navegación principal)$/ });
  }

  const menu = await openMenu(page);

  await menu.getByRole('link', { name: /^(Your account|Tu cuenta)$/ }).click();

  return page.getByRole('main');
}

export async function logout(page: Page): Promise<void> {
  const existing = page.getByRole('button', { name: 'Sign out', exact: true });
  const onAccountSurface = new URL(page.url()).hostname === 'app.nive.localhost';

  const directlyReachable = await existing.isVisible();

  if (!onAccountSurface && !directlyReachable) {
    await openMenu(page);
  }

  await existing.click();

  await expect(page.getByRole('heading', { name: 'Sign-in options', exact: true })).toBeVisible();
}

export async function requestRecoveryCode(
  page: Page,
  email: string,
  flow: 'reset' | 'recovery',
  locale = 'en',
): Promise<void> {
  const reset = flow === 'reset';
  const endpoint = `/auth/${reset ? 'password/reset/request' : 'recovery/request'}`;

  await page.goto(surfacePath('auth', `/${locale}/auth/${reset ? 'forgot-password' : 'recovery'}`));

  const [response] = await Promise.all([
    page.waitForResponse((result) => result.url().endsWith(endpoint) && result.request().method() === 'POST'),
    submitEmailEntry(page, email),
  ]);

  expect(response.status()).toBe(202);
}

export async function submitEmailEntry(page: Page, email: string): Promise<void> {
  const form = page.locator('app-email-entry');
  const submit = form.getByRole('button');

  await expect(submit).toBeEnabled();

  await form.getByRole('textbox').fill(email);

  // Firefox can deliver pointerup without a click on this form, including after it is already hydrated.
  await submit.press('Enter');
}

export async function passwordStart(page: Page, email: string, value = password): Promise<void> {
  await page.goto(surfacePath('auth', '/en/auth/sign-in/password?returnTo=/home'));

  await page.getByLabel('Email address', { exact: true }).fill(email);

  await page.getByLabel('Password', { exact: true }).fill(value);

  await completeAuthRequest(page, 'password/sign-in', () =>
    page.getByRole('button', { name: 'Sign in', exact: true }).click(),
  );

  await expect(page.getByRole('heading', { name: 'Confirm your sign-in', exact: true })).toBeVisible();
}

export const runtimeTest = base.extend<{ runtime: RuntimeFactory }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires destructured fixture dependencies.
  runtime: async ({}, use) => {
    const { useRuntimes } = await import('./runtime');

    await useRuntimes(use);
  },
});

export const test = runtimeTest.extend<{ consoleErrors: void; rateLimitIsolation: void }>({
  consoleErrors: [async ({ browser }, use, info) => captureBrowserFailures(browser, use, info), { auto: true }],
  rateLimitIsolation: [
    async ({ consoleErrors: _consoleErrors, context }, use) => {
      await context.setExtraHTTPHeaders({ ...authClientHeaders(), 'x-e2e-telemetry-scope': randomUUID() });

      await context.route('https://accounts.google.com/**', (route) => route.abort());

      await context.route(/^https:\/\/accounts\.google\.com\/gsi\/client(?:\?|$)/, (route) =>
        route.fulfill({
          contentType: 'application/javascript',
          body: 'window.google = { accounts: { id: { initialize() {}, renderButton() {}, cancel() {} } } };',
        }),
      );

      // Independent journeys share the fixture's service-wide auth budget.
      // Renew only that bucket in the isolated database and retain all client limits.
      const pool = await isolatedPool();

      try {
        await pool.query("DELETE FROM auth_rate_limits WHERE key = 'global'");
      } finally {
        await pool.end();
      }

      await use();
    },
    { auto: true },
  ],
});

export async function observeBrowserActivities(page: Page): Promise<BrowserActivity[]> {
  const activities: BrowserActivity[] = [];

  await page.addInitScript((key) => localStorage.setItem(key, 'accept:0-0-0-1'), browserConsentKey);

  page.on('response', (response) => {
    if (!(response.url().endsWith('/telemetry/activity') && response.status() === 202)) {
      return;
    }

    const activity: BrowserActivity = response.request().postDataJSON();

    if (activity.kind !== 'usage') {
      activities.push(activity);
    }
  });

  return activities;
}
