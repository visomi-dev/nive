/* eslint-disable playwright/no-skipped-test -- Cohorts are explicit. */
import { createHash, randomBytes } from 'node:crypto';

import {
  button,
  enterEmail,
  enterSignup,
  mode,
  sessionHeaders,
  verifyEmail,
  verifyRegistration,
} from './support/combined-passkey';
import {
  address,
  authClientHeaders,
  expireAuthentication,
  expireSession,
  expect,
  surfacePath,
  test,
} from './support/fixtures';

test(
  'hands a combined session to app and auth through a one-use destination-bound exchange',
  { tag: ['@sign-in', '@sign-up', '@passkeys'] },
  async ({ page, context }) => {
    test.skip(mode === 'off', 'Requires a combined sign-up cohort');

    await context.credentials.install();

    const email = address();

    await enterSignup(page);

    await enterEmail(page, email);

    await verifyEmail(page, email);

    await button(page, 'Use the same passkey').waitFor();

    await expireAuthentication(email);

    const vault = new URL(surfacePath('vault', '/')).origin;
    const staleHeaders = await sessionHeaders(page, vault);

    const stale = await context.request.post(`${vault}/api/auth/handoff/issue`, {
      headers: staleHeaders,
      data: { challenge: randomBytes(32).toString('base64url'), target: new URL(surfacePath('app', '/')).origin },
    });

    expect(stale.status()).toBe(403);

    for (const { destination, query, landing } of [
      { destination: 'app', query: '?to=app&returnTo=%2Faccount', landing: surfacePath('app', '/en/account') },
      { destination: 'auth', query: '?to=auth', landing: surfacePath('vault', '/en/welcome') },
    ]) {
      await page.route(
        '**/auth/handoff/exchange',
        async (route) => {
          const request = route.request();
          const origin = new URL(request.url()).origin;
          const wrongOrigin = new URL(surfacePath('vault', '/')).origin;
          const data = request.postDataJSON();

          const wrongDestinationHeaders = await sessionHeaders(page, wrongOrigin);

          const wrongDestination = await context.request.post(`${wrongOrigin}/api/auth/handoff/exchange`, {
            data,
            headers: wrongDestinationHeaders,
          });
          const session = await context.request.get(request.url().replace('/handoff/exchange', '/session'));
          const { csrfToken } = await session.json();

          const wrongProof = await context.request.post(request.url(), {
            data: { ...data, verifier: randomBytes(32).toString('base64url') },
            headers: { origin, 'x-csrf-token': csrfToken },
          });

          expect([wrongDestination.status(), wrongProof.status()]).toEqual([401, 401]);

          await route.continue();
        },
        { times: 1 },
      );

      const exchange = page.waitForResponse((response) => response.url().endsWith('/handoff/exchange'));

      await page.goto(`/en/passkey/sign-in${query}`);

      await button(page, 'Sign in with a passkey').click();

      const replied = await exchange;

      expect(replied.ok()).toBe(true);
      expect(new URL(replied.url()).hostname).toBe(`${destination}.nive.localhost`);

      const request = replied.request();
      const session = await context.request.get(request.url().replace('/handoff/exchange', '/session'));
      const { csrfToken, authenticated, access } = await session.json();

      expect(authenticated).toBe(true);
      expect(access).toBe('full');

      const replay = await context.request.post(request.url(), {
        data: request.postDataJSON(),
        headers: { origin: new URL(request.url()).origin, 'x-csrf-token': csrfToken },
      });

      expect(replay.status()).toBe(401);

      await expect(page).toHaveURL(landing);
    }
  },
);

test(
  'starts over after an uncommitted signup challenge was replaced',
  { tag: ['@sign-in', '@sign-up', '@passkeys'] },
  async ({ page, context }) => {
    test.skip(mode === 'off', 'Requires combined signup');

    await context.credentials.install();

    await enterSignup(page);

    await page.route(verifyRegistration, (route) => route.abort(), { times: 1 });

    await enterEmail(page, address());

    const resume = button(page, 'Resume account setup');

    await expect(resume).toBeEnabled();

    const vault = new URL(page.url()).origin;
    const replacedHeaders = await sessionHeaders(page, vault);

    const replaced = await context.request.post(`${vault}/api/auth/passkeys/combined/registration/options`, {
      headers: replacedHeaders,
      data: { email: address(), preview: true },
    });

    expect(replaced.ok()).toBe(true);

    await resume.click();

    await button(page, 'Start over').click();

    await expect(page.getByLabel('Email address', { exact: true })).toHaveValue('');

    await page.reload();

    await expect(button(page, 'Resume account setup')).toHaveCount(0);

    await expect(button(page, 'Create my passkey')).toBeVisible();
  },
);

test(
  'returns to vault settings after step-up with only a vault cookie',
  { tag: ['@sign-in', '@sign-up', '@passkeys'] },
  async ({ page, context }) => {
    test.skip(mode === 'off', 'Requires combined signup');

    await context.credentials.install();

    const email = address();

    await enterSignup(page);

    await enterEmail(page, email);

    await verifyEmail(page, email);

    await expect(button(page, 'Use a PIN')).toBeVisible();

    await expireAuthentication(email);

    const requestedPrf: boolean[] = [];

    await page.exposeFunction('recordStepUpPrf', (requested: boolean) => requestedPrf.push(requested));

    await page.addInitScript(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      const record = (window as unknown as Window & { recordStepUpPrf: (requested: boolean) => Promise<void> })
        .recordStepUpPrf;

      navigator.credentials.get = async (options) => {
        await record(Boolean(options?.publicKey?.extensions?.prf));

        return get(options);
      };
    });

    await page.goto('/en/vault/passkeys');

    const name = page.getByLabel('Name', { exact: true });
    const rename = button(page, 'Rename passkey');

    await name.fill('Synthetic renamed passkey');

    await rename.click();

    await expect(page).toHaveURL(/\/passkey\/sign-in\?/);

    const steppedUp = page.waitForResponse('**/auth/passkeys/combined/step-up/verify');

    await button(page, 'Confirm with your passkey').click();

    await expect(steppedUp.then((response) => response.ok())).resolves.toBe(true);

    await expect(page).toHaveURL('/en/vault/passkeys');

    expect(requestedPrf).toEqual([false]);

    await expect(name).toHaveValue('');

    await name.fill('Synthetic renamed passkey');

    await rename.click();

    await expect(page.getByRole('heading', { name: 'Synthetic renamed passkey' })).toBeVisible();
  },
);

test(
  'rejects a different account at the step-up destination after session expiry',
  { tag: ['@sign-in', '@sign-up', '@passkeys'] },
  async ({ page, context, browser }, info) => {
    test.skip(mode === 'off', 'Requires combined signup');

    await context.credentials.install();

    const email = address();

    await enterSignup(page);

    await enterEmail(page, email);

    await verifyEmail(page, email);

    await expect(button(page, 'Use a PIN')).toBeVisible();

    await page.goto('/en/passkey/sign-in?to=app');

    await button(page, 'Sign in with a passkey').click();

    await expect(page).toHaveURL(surfacePath('app', '/en/account'));

    const app = new URL(page.url()).origin;
    const startHeaders = await sessionHeaders(page, app);

    const start = await context.request.post(`${app}/api/auth/handoff/step-up`, {
      headers: startHeaders,
      data: { target: 'app' },
    });

    expect(start.ok()).toBe(true);
    const { intent } = await start.json();

    await expireSession(email);

    const other = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      await other.credentials.install();

      const wrong = await other.newPage();
      const vault = new URL(surfacePath('vault', '/')).origin;
      const email2 = address();

      await enterSignup(wrong);

      await enterEmail(wrong, email2);

      await verifyEmail(wrong, email2);

      await expect(button(wrong, 'Use a PIN')).toBeVisible();

      const verifier = randomBytes(32).toString('base64url');
      const challenge = createHash('sha256')
        .update(JSON.stringify([verifier, intent]))
        .digest('base64url');
      const issueHeaders = await sessionHeaders(wrong, vault);

      const issue = await other.request.post(`${vault}/api/auth/handoff/issue`, {
        data: { challenge, target: app },
        headers: issueHeaders,
      });

      expect(issue.ok()).toBe(true);
      const { handoffCode } = await issue.json();
      const exchangeHeaders = await sessionHeaders(page, app);

      const exchange = await context.request.post(`${app}/api/auth/handoff/exchange`, {
        data: { code: handoffCode, verifier, intent },
        headers: exchangeHeaders,
      });

      expect(exchange.status()).toBe(401);
      const error = await exchange.json();

      expect(error).toEqual({ error: 'authentication_required' });
      const session = await context.request.get(`${app}/api/auth/session`);

      const status = await session.json();

      expect(status).toMatchObject({ authenticated: false });
    } finally {
      await other.close();
    }
  },
);
