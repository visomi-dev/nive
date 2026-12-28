import {
  button,
  enterEmail,
  enterSignup,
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
  'uses the same verified passkey session in account and vault',
  { tag: ['@sign-in', '@sign-up', '@passkeys'] },
  async ({ page, context }) => {
    await context.credentials.install();

    const email = address();

    await enterSignup(page);

    await enterEmail(page, email);

    await verifyEmail(page, email);

    await button(page, 'Use the same passkey').waitFor();

    await expireAuthentication(email);

    await page.goto('/app/en/passkey/sign-in?signedOut=1&returnTo=%2Faccount');

    await button(page, 'Sign in').click();

    await expect(page).toHaveURL(surfacePath('app', '/app/en/account'));

    const session = await context.request.get('/api/auth/session');

    const body = await session.json();
    const cookies = await context.cookies();

    expect(body).toMatchObject({ authenticated: true, access: 'full', method: 'passkey' });
    expect(cookies.filter(({ name }) => name === 'visomi.sid')).toHaveLength(1);

    await page.getByRole('link', { name: 'Open Nive', exact: true }).click();

    await expect(page).toHaveURL(/\/app\/en\/(home|welcome)$/);
  },
);

test(
  'starts over after an uncommitted signup challenge was replaced',
  { tag: ['@sign-in', '@sign-up', '@passkeys'] },
  async ({ page, context }) => {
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
      data: { email: address() },
    });

    expect(replaced.ok()).toBe(true);

    await resume.click();

    await button(page, 'Start over').click();

    await expect(page.getByLabel('Email address', { exact: true })).toHaveValue('');

    await page.reload();

    await expect(button(page, 'Resume account setup')).toHaveCount(0);

    await expect(button(page, 'Create my account')).toBeVisible();
  },
);

test(
  'returns to vault settings after step-up with only a vault cookie',
  { tag: ['@sign-in', '@sign-up', '@passkeys'] },
  async ({ page, context }) => {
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

    await page.goto('/app/en/vault/passkeys');

    const name = page.getByLabel('Name', { exact: true });
    const rename = button(page, 'Rename passkey');

    await name.fill('Synthetic renamed passkey');

    await rename.click();

    await expect(page).toHaveURL(/\/passkey\/sign-in\?/);

    const steppedUp = page.waitForResponse('**/auth/passkeys/combined/step-up/verify');

    await button(page, 'Confirm with your passkey').click();

    await expect(steppedUp.then((response) => response.ok())).resolves.toBe(true);

    await expect(page).toHaveURL('/app/en/vault/passkeys');

    expect(requestedPrf).toEqual([false]);

    await expect(name).toHaveValue('');

    await name.fill('Synthetic renamed passkey');

    await rename.click();

    await expect(page.getByRole('heading', { name: 'Synthetic renamed passkey' })).toBeVisible();
  },
);

test(
  'binds a passkey step-up intent to the original session and account',
  { tag: ['@sign-in', '@sign-up', '@passkeys'] },
  async ({ page, context, browser }, info) => {
    await context.credentials.install();

    const email = address();

    await enterSignup(page);

    await enterEmail(page, email);

    await verifyEmail(page, email);

    await expect(button(page, 'Use a PIN')).toBeVisible();

    await page.goto('/app/en/passkey/sign-in?signedOut=1&returnTo=%2Faccount');

    await button(page, 'Sign in').click();

    await expect(page).toHaveURL(surfacePath('app', '/app/en/account'));

    const app = new URL(page.url()).origin;
    const startHeaders = await sessionHeaders(page, app);

    const start = await context.request.post(`${app}/api/auth/passkeys/combined/step-up/start`, {
      headers: startHeaders,
      data: {},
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

      const issueHeaders = await sessionHeaders(wrong, vault);
      const options = `${app}/api/auth/passkeys/combined/step-up/options`;
      const differentAccount = await other.request.post(options, {
        data: { intent },
        headers: issueHeaders,
      });

      expect(differentAccount.status()).toBe(400);
      const foreignResult = await differentAccount.json();

      expect(foreignResult).toEqual({ error: 'challenge_invalid' });

      const expiredHeaders = await sessionHeaders(page, app);
      const expired = await context.request.post(options, {
        data: { intent },
        headers: expiredHeaders,
      });

      expect(expired.status()).toBe(400);
      const expiredResult = await expired.json();

      expect(expiredResult).toEqual({ error: 'challenge_invalid' });
      const session = await context.request.get(`${app}/api/auth/session`);

      const status = await session.json();

      expect(status).toMatchObject({ authenticated: false });
    } finally {
      await other.close();
    }
  },
);
