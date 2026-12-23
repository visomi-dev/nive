/* eslint-disable playwright/no-skipped-test -- Cohorts and authenticator support are explicit. */
/* eslint-disable playwright/valid-test-tags -- The impact guard validates the shared literal tags at discovery. */
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Page, Request } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { gatewayCaptureFiles } from './support/auth-fixture-config';
import { address, authClientHeaders, expect, logout, surfacePath, test, virtualPasskey } from './support/fixtures';
import { openPersonal } from './support/ledger';
import { connectRuntimeMcp, runtime, runtimeProcess } from './support/runtime';
import { completeShortPin } from './support/short-signup';

const mode = process.env['SINGLE_PASSKEY_SIGNUP'] ?? 'off';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
const verifyRegistration = '**/auth/passkeys/combined/registration/verify';
const verifyAssertion = '**/auth/passkeys/combined/authentication/verify';
const combinedTags = ['@sign-in', '@sign-up', '@passkeys', '@vault-setup', '@vault-unlock', '@runtime'];

const copy = {
  en: { create: 'Create my passkey', email: 'Email address', code: 'Verification code' },
  es: { create: 'Crear mi llave de acceso', email: 'Correo electrónico', code: 'Código de verificación' },
} as const;

async function enterSignup(page: Page, locale: 'en' | 'es' = 'en') {
  await page.goto(surfacePath('auth', `/${locale}/auth/sign-up`));

  if (mode === 'preview') {
    await expect(page.getByLabel(copy[locale].email, { exact: true })).toBeVisible();

    await page.goto(surfacePath('vault', `/${locale}/passkey/sign-up?preview=1`));
  } else {
    await link(page, copy[locale].create).click();
  }

  await expect(page).toHaveURL(/vault\.nive\.localhost:\d+\/(?:en|es)\/passkey\/sign-up/);

  await expect(button(page, copy[locale].create)).toBeVisible();
}

async function enterEmail(page: Page, email: string, locale: 'en' | 'es' = 'en') {
  await page.getByLabel(copy[locale].email, { exact: true }).fill(email);

  await button(page, copy[locale].create).click();
}

async function verifyEmail(page: Page, email: string, locale: 'en' | 'es' = 'en') {
  const code = page.getByLabel(copy[locale].code, { exact: true });

  await expect(code).toBeVisible();

  const value = await readMailCode(email);

  await code.fill(value);
}

async function finishPrfSignup(page: Page): Promise<void> {
  // CDP exposes PRF during get(). Its create() behavior depends on the bundled Chromium.
  const welcome = page.waitForURL('**/en/welcome');
  const fallback = button(page, 'Use the same passkey');

  await Promise.race([welcome, fallback.waitFor()]);

  const needsFallback = await fallback.isVisible();

  if (needsFallback) {
    await fallback.click();
  }

  await welcome;
}

function inspectCredential(request: Request, registration: boolean) {
  const data = request.postDataJSON() as { response: { response: Record<string, unknown> } };

  expect(Object.keys(data).sort()).toEqual(['challengeId', 'response']);
  expect(Object.keys(data.response).sort()).toEqual(['id', 'rawId', 'response', 'type']);
  const fields = Object.keys(data.response.response);

  if (registration) {
    expect(fields.every((key) => ['clientDataJSON', 'attestationObject', 'transports'].includes(key))).toBe(true);
  } else {
    expect(
      fields.every((key) => ['clientDataJSON', 'authenticatorData', 'signature', 'userHandle'].includes(key)),
    ).toBe(true);
  }
}

async function signIn(page: Page, path = '') {
  await page.goto(surfacePath('auth', `/en/auth/sign-in${path}`));

  await link(page, 'Use your sign-in and vault passkey').click();

  await expect(page).toHaveURL(/vault\.nive\.localhost:\d+\/en\/passkey\/sign-in/);

  await button(page, 'Sign in with a passkey').click();
}

test('keeps the regular signup and blocks combined enrollment when off', { tag: combinedTags }, async ({ page }) => {
  test.skip(mode !== 'off', 'Requires the default switch setting');

  await page.goto(surfacePath('auth', '/en/auth/sign-up'));

  await expect(button(page, 'Create with fingerprint or face')).toBeVisible();

  await expect(page.getByLabel('Email address', { exact: true })).toBeVisible();

  await expect(link(page, 'Create my passkey')).toHaveCount(0);

  await page.goto('/en/passkey/sign-up?preview=1');

  const reply = page.waitForResponse('**/auth/passkeys/combined/registration/options');

  await enterEmail(page, address());

  const response = await reply;

  expect(response.status()).toBe(403);
});

test(
  'resumes canceled and interrupted signup, then uses a PIN without PRF',
  { tag: combinedTags },
  async ({ page, context }) => {
    test.skip(mode === 'off', 'Requires a combined sign-up cohort');

    await context.credentials.install();

    await enterSignup(page);

    const email = address();

    await page.evaluate(() => {
      const credentials = navigator.credentials;
      const create = credentials.create.bind(credentials);

      credentials.create = () => {
        credentials.create = create;

        return Promise.reject(new DOMException('Synthetic cancellation', 'NotAllowedError'));
      };
    });

    await enterEmail(page, email);

    await expect(page.getByText(/request was canceled/)).toBeVisible();

    const verify = page.waitForRequest(verifyRegistration);

    await enterEmail(page, email);

    const verifyRequest = await verify;

    inspectCredential(verifyRequest, true);

    await expect(page.getByLabel('Verification code', { exact: true })).toBeVisible();

    await page.reload();

    await verifyEmail(page, email);

    const assertion = page.waitForRequest(verifyAssertion);

    await button(page, 'Use the same passkey').click();

    const assertionRequest = await assertion;

    inspectCredential(assertionRequest, false);

    await expect(page.getByText('Use your passkey to sign in and a PIN to unlock your vault.')).toBeVisible();

    await button(page, 'Set up a vault PIN').click();

    await completeShortPin(page, 'en');

    await expect(page.getByRole('heading', { name: 'Your plan', exact: true })).toBeVisible();
  },
);

test(
  'uses one credential for signup and returning custody without sending PRF',
  { tag: combinedTags },
  async ({ page, browser, browserName }, info) => {
    test.skip(mode === 'off' || browserName !== 'chromium', 'Requires Chromium PRF and enabled combined sign-up');
    const { authenticatorId, credentialIds, cdp } = await virtualPasskey(page);
    const assertions: string[] = [];
    const email = address();

    cdp.on('WebAuthn.credentialAsserted', ({ credential }) => assertions.push(credential.credentialId));

    await enterSignup(page);

    const registration = page.waitForRequest(verifyRegistration);

    await enterEmail(page, email);

    const registrationRequest = await registration;

    inspectCredential(registrationRequest, true);

    await verifyEmail(page, email);

    await finishPrfSignup(page);

    await button(page, 'See my plan').click();

    await button(page, 'Create your vault').click();

    await expect(page).toHaveURL('/en/home', { timeout: 30_000 });

    const vaultCredentials = await credentialIds('vault.nive.localhost');
    const allCredentials = await credentialIds();

    expect(vaultCredentials).toHaveLength(1);
    expect(allCredentials).toEqual(vaultCredentials);
    expect(assertions).toHaveLength(0);

    await logout(page);

    const challenge = page.waitForRequest(verifyAssertion);

    await signIn(page);

    const challengeRequest = await challenge;

    inspectCredential(challengeRequest, false);

    await expect(openPersonal(page)).toBeVisible({ timeout: 20_000 });

    expect(assertions).toEqual(vaultCredentials);

    const origin = new URL(challengeRequest.url()).origin;
    const headers = await sessionHeaders(page, origin);
    const replay = await page.request.post(challengeRequest.url(), { data: challengeRequest.postDataJSON(), headers });
    const error = await replay.json();

    expect(replay.status()).toBe(400);
    expect(error).toEqual({ error: 'challenge_invalid' });

    await page.goto('/en/vault/passkeys');

    await button(page, 'Remove passkey').click();

    await expect(page.getByText('Save your 12 words before removing this passkey.')).toBeVisible();

    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    const fresh = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const peer = await fresh.newPage();
      const synced = await virtualPasskey(peer);

      await synced.cdp.send('WebAuthn.addCredential', {
        authenticatorId: synced.authenticatorId,
        credential: credentials[0],
      });

      await signIn(peer);

      await expect(peer).toHaveURL('/en/vault?open=combined');

      await expect(link(peer, 'Link a device')).toBeVisible();

      await expect(openPersonal(peer)).toHaveCount(0);
    } finally {
      await fresh.close();
    }
  },
);

test(
  'hands a combined session to app and auth through a one-use destination-bound exchange',
  { tag: combinedTags },
  async ({ page, context }) => {
    test.skip(mode === 'off', 'Requires a combined sign-up cohort');

    await context.credentials.install();

    const email = address();

    await enterSignup(page);

    await enterEmail(page, email);

    await verifyEmail(page, email);

    await button(page, 'Use the same passkey').waitFor();

    for (const { destination, query } of [
      { destination: 'app', query: '?to=app&returnTo=%2Faccount' },
      { destination: 'auth', query: '?to=auth' },
    ]) {
      const exchange = page.waitForResponse((response) => response.url().endsWith('/handoff/exchange'));

      await page.goto(`/en/passkey/sign-in${query}`);

      await button(page, 'Sign in with a passkey').click();

      const replied = await exchange;

      expect(replied.ok()).toBe(true);
      expect(new URL(replied.url()).hostname).toBe(`${destination}.nive.localhost`);

      const request = replied.request();
      const session = await context.request.get(request.url().replace('/handoff/exchange', '/session'));
      const { csrfToken } = await session.json();
      const replay = await context.request.post(request.url(), {
        data: request.postDataJSON(),
        headers: { origin: new URL(request.url()).origin, 'x-csrf-token': csrfToken },
      });

      expect(replay.status()).toBe(401);

      await expect(page).toHaveURL(surfacePath('app', '/en/account'));
    }
  },
);

test(
  'rejects extension fields and keeps synthetic PRF data out of diagnostics',
  { tag: combinedTags },
  async ({ page, context }) => {
    test.skip(mode === 'off', 'Requires a combined sign-up cohort');

    await context.credentials.install();

    await enterSignup(page);

    const marker = 'synthetic-prf-marker-vis333';
    const rejection = page.waitForResponse(verifyRegistration);

    await page.route(
      verifyRegistration,
      (route) => {
        const data = route.request().postDataJSON();

        return route.continue({
          postData: { ...data, response: { ...data.response, clientExtensionResults: { prf: { results: marker } } } },
        });
      },
      { times: 1 },
    );

    await enterEmail(page, address());

    const refused = await rejection;

    expect(refused.status()).toBe(400);

    const { stdout, stderr, traces } = gatewayCaptureFiles;
    const [logs, errors, spans] = await Promise.all(
      [stdout, stderr, traces].map((file) => readFile(join(process.env['E2E_TELEMETRY_DIR']!, file), 'utf8')),
    );
    const exported = spans
      .split('\n')
      .filter(Boolean)
      .map((line) => Buffer.from(JSON.parse(line), 'base64'));

    expect([logs, errors, ...exported].some((capture) => capture.includes(marker))).toBe(false);
  },
);

for (const locale of ['en', 'es'] as const) {
  test(`captures the ${locale} mobile sign-up`, { tag: combinedTags }, async ({ page, browserName }) => {
    const path = process.env['VIS333_SCREENSHOTS_DIR'];

    test.skip(mode === 'off' || browserName !== 'chromium' || !path, 'Optional mobile evidence from enabled Chromium');

    await page.setViewportSize({ width: 390, height: 844 });

    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });

    await enterSignup(page, locale);

    await expect(page.getByLabel(copy[locale].email)).toBeVisible();

    await page.evaluate(() => document.fonts.ready);

    await mkdir(path!, { recursive: true });

    await page.screenshot({ path: join(path!, `signup-${locale}.png`), animations: 'disabled' });
  });
}

test(
  'published MCP 0.3.0 signs in and joins a combined-only account',
  { tag: combinedTags },
  async ({ page, baseURL, context, browserName }) => {
    const publishedBundle = process.env['VIS333_PUBLISHED_MCP_BUNDLE'];

    test.skip(
      mode === 'off' || browserName !== 'chromium' || !publishedBundle,
      'Requires enabled sign-up and published package',
    );

    await context.credentials.install();

    const email = address();

    await enterSignup(page);

    await enterEmail(page, email);

    await verifyEmail(page, email);

    await button(page, 'Set up a vault PIN').click();

    await completeShortPin(page, 'en');

    await button(page, 'See my plan').click();

    await expect(page).toHaveURL('/en/home', { timeout: 30_000 });

    const local = await runtime(baseURL!, { publishedBundle });
    const login = runtimeProcess(local.env, ['login', '--email', email]);

    try {
      await expect.poll(() => /^Approve at: .+$/m.test(login.output())).toBe(true);

      const reviewUrl = /^Approve at: (.+)$/m.exec(login.output())![1];
      const code = /^Pairing code: (\d{6})$/m.exec(login.output())![1];

      await page.goto(reviewUrl);

      await link(page, 'Use your sign-in and vault passkey').click();

      await button(page, 'Sign in with a passkey').click();

      await page.getByLabel('Pairing code', { exact: true }).fill(code);

      await button(page, 'Approve request').click();

      await login.success();

      const joinVault = local.command(['join']);

      try {
        await joinVault.respond('New vault PIN: ', '208146');

        await joinVault.respond('Confirm new vault PIN: ', '208146');

        await expect.poll(() => /^Approve at: .+$/m.test(joinVault.output())).toBe(true);

        const joinUrl = /^Approve at: (.+)$/m.exec(joinVault.output())![1];
        const pairing = /^Vault pairing code: (\d{8})$/m.exec(joinVault.output())![1];

        await page.goto(joinUrl);

        await link(page, 'Unlock your vault').click();

        await page.getByLabel('Local unlock PIN', { exact: true }).fill('048261');

        await expect(openPersonal(page)).toBeVisible();

        await link(page, 'Link a device').click();

        await link(page, 'Review request').click();

        await page.getByLabel('Pairing code', { exact: true }).fill(pairing);

        await page.getByLabel('Confirm local PIN', { exact: true }).fill('048261');

        await button(page, 'Approve this device').click();

        await joinVault.success();

        const mcp = await connectRuntimeMcp(local.env);

        try {
          const { tools } = await mcp.client.listTools();

          expect(tools.some(({ name }) => name === 'nive_bootstrap')).toBe(true);
        } finally {
          await mcp.close();
        }
      } finally {
        joinVault.child.kill();
      }
    } finally {
      login.child.kill();

      await local.stop();
    }
  },
);

test(
  'rejects registration at a sibling origin and under the parent RP',
  { tag: combinedTags },
  async ({ page, context }) => {
    test.skip(mode === 'off', 'Requires combined signup');

    await context.credentials.install();

    await enterSignup(page);

    const sibling = new URL(surfacePath('auth', '/')).origin;
    const deniedOrigin = page.waitForResponse(verifyRegistration);

    await page.route(
      verifyRegistration,
      (route) => {
        const data = route.request().postDataJSON();
        const clientData = JSON.parse(Buffer.from(data.response.response.clientDataJSON, 'base64url').toString('utf8'));

        clientData.origin = sibling;
        data.response.response.clientDataJSON = Buffer.from(JSON.stringify(clientData)).toString('base64url');

        return route.continue({ postData: data });
      },
      { times: 1 },
    );

    await enterEmail(page, address());

    const originResponse = await deniedOrigin;
    const originError = await originResponse.json();

    expect(originError).toEqual({ error: 'passkey_invalid' });

    await page.evaluate(() => sessionStorage.removeItem('nive:combined-registration:v1'));

    await page.reload();

    await page.evaluate(() => {
      const create = navigator.credentials.create.bind(navigator.credentials);

      navigator.credentials.create = (options) => {
        if (options?.publicKey) {
          options.publicKey.rp.id = 'nive.localhost';
        }

        return create(options);
      };
    });

    const deniedRp = page.waitForResponse(verifyRegistration);

    await enterEmail(page, address());

    const rpResponse = await deniedRp;
    const rpError = await rpResponse.json();

    expect(rpError).toEqual({ error: 'passkey_invalid' });
  },
);

test(
  'recovers a lost registration response without creating a second credential',
  { tag: combinedTags },
  async ({ page, browserName }) => {
    test.skip(mode === 'off' || browserName !== 'chromium', 'Requires combined signup and a credential inventory');
    const { credentialIds } = await virtualPasskey(page, false);
    const email = address();

    await enterSignup(page);

    await page.route(
      verifyRegistration,
      async (route) => {
        const response = await route.fetch();

        expect(response.status()).toBe(201);

        await route.abort();
      },
      { times: 1 },
    );

    await enterEmail(page, email);

    await resumeSignup(page);

    await verifyEmail(page, email);

    await expect(button(page, 'Set up a vault PIN')).toBeVisible();

    const keys = await credentialIds();

    expect(keys).toHaveLength(1);
  },
);

async function resumeSignup(page: Page): Promise<void> {
  const code = page.getByLabel('Verification code', { exact: true });
  const enabled = page.locator(':enabled');
  const resend = button(page, 'Send an email code').and(enabled);
  const resume = button(page, 'Resume account setup').and(enabled);

  await expect(code.or(resend).or(resume)).toBeVisible();

  const needsResume = await resume.isVisible();

  if (needsResume) {
    await resume.click();
  }

  await expect(code.or(resend)).toBeVisible();

  const needsCode = await resend.isVisible();

  if (needsCode) {
    await resend.click();
  }
}

test(
  'removing a combined credential requires another sign-in method and revokes its session',
  {
    tag: combinedTags,
  },
  async ({ page, context }) => {
    test.skip(mode === 'off', 'Requires combined signup');

    await context.credentials.install();

    const email = address();

    await enterSignup(page);

    await enterEmail(page, email);

    await verifyEmail(page, email);

    await expect(button(page, 'Set up a vault PIN')).toBeVisible();

    const vault = new URL(surfacePath('vault', '/')).origin;
    const app = new URL(surfacePath('app', '/')).origin;
    const request = context.request;
    const listed = await request.get(`${vault}/api/vault/unlock-passkeys`);
    const { credentials } = await listed.json();

    expect(credentials).toEqual([expect.objectContaining({ combined: true })]);

    const id = credentials[0].id;
    const url = `${vault}/api/vault/unlock-passkeys/${id}`;
    const vaultHeaders = await sessionHeaders(page, vault);
    const tooFew = await request.delete(url, { headers: vaultHeaders });
    const error = await tooFew.json();

    expect(tooFew.status()).toBe(409);
    expect(error).toEqual({ error: 'last_access_method' });

    await page.goto('/en/passkey/sign-in?to=app');

    await button(page, 'Sign in with a passkey').click();

    await expect(page).toHaveURL(surfacePath('app', '/en/account'));

    const appHeaders = await sessionHeaders(page, app);
    const added = await request.post(`${app}/api/auth/password/add`, {
      headers: appHeaders,
      data: { password: 'Synthetic login password 333' },
    });

    expect(added.ok()).toBe(true);

    await page.goto('/en/passkey/sign-in');

    await button(page, 'Sign in with a passkey').click();

    await expect(page).toHaveURL('/en/vault?open=combined');

    const reauthenticated = await sessionHeaders(page, vault);
    const removed = await request.delete(url, { headers: reauthenticated });

    expect(removed.status()).toBe(204);

    await page.goto('/en/passkey/sign-in');

    const rejected = page.waitForResponse(verifyAssertion);

    await button(page, 'Sign in with a passkey').click();

    const signedOut = await rejected;

    expect(signedOut.status()).toBe(400);
  },
);

async function sessionHeaders(page: Page, origin: string) {
  const response = await page.request.get(`${origin}/api/auth/session`);
  const { csrfToken } = await response.json();

  return { origin, 'x-csrf-token': csrfToken };
}

test(
  'evaluates the same credential once after a reload discards the creation result',
  {
    tag: combinedTags,
  },
  async ({ page, browserName }) => {
    test.skip(mode === 'off' || browserName !== 'chromium', 'Requires enabled signup and Chromium PRF');
    const { cdp, credentialIds } = await virtualPasskey(page);
    const assertions: string[] = [];
    const email = address();

    cdp.on('WebAuthn.credentialAsserted', ({ credential }) => assertions.push(credential.credentialId));

    await enterSignup(page);

    await enterEmail(page, email);

    await expect(page.getByLabel('Verification code', { exact: true })).toBeVisible();

    await page.reload();

    await verifyEmail(page, email);

    await button(page, 'Use the same passkey').click();

    await expect(page).toHaveURL('/en/welcome');

    const keys = await credentialIds('vault.nive.localhost');

    expect(keys).toHaveLength(1);
    expect(assertions).toEqual(keys);
  },
);
