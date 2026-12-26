import type { Page, Request, Response, TestInfo } from '@playwright/test';

import {
  expectLedgerAccount,
  ledgerAccount,
  lockPersonalVault,
  personalTopic,
  openPersonal,
  publishLedgerAccount,
} from './support/ledger';
import {
  authClientHeaders,
  saveRecoveryWords,
  expect,
  expireSession,
  createAccountPasskey,
  signup,
  surfacePath,
  test,
  vaultUnlockUrl,
  virtualPasskey,
  waitForRequestWindow,
} from './support/fixtures';
import {
  firstDocument,
  expectAuthenticatedDocument,
  observeHydration,
  hydrationSession,
} from './support/session-reload';
import { pinSignInOnlyProviders } from './support/sign-in-providers';

const note = 'Synthetic note already opened before reload';
const vaultPath = '/en/vault';
const vaultApi = '/api/vault/';

async function captureLockedScreen(page: Page, info: TestInfo, state: string): Promise<void> {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });

    await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

    await page.evaluate(() => document.fonts.ready);

    await page.screenshot({ path: info.outputPath(`${state}-${colorScheme}.png`), animations: 'disabled' });
  }
}

test.beforeEach(async ({ context }) => {
  await observeHydration(context);
});

async function setupVault(page: Page) {
  await page.goto(vaultPath);

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();
}

async function setupPinVault(page: Page) {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await signup(page);

  await setupVault(page);

  await page.getByRole('button', { name: 'Use a PIN', exact: true }).click();

  await page.getByLabel('Your PIN', { exact: true }).fill('048261');

  await page.getByLabel('Repeat your PIN', { exact: true }).fill('048261');

  await page.getByRole('button', { name: 'Create PIN', exact: true }).click();

  await saveRecoveryWords(page);

  await expect(openPersonal(page)).toBeVisible();
}

function expectSignInRedirect(status: number, location: string | undefined, protectedUrl: string) {
  const target = new URL(protectedUrl);
  const redirect = new URL(location ?? '', target);

  expect(status).toBe(302);
  const auth = new URL(target);

  auth.hostname = 'auth.nive.localhost';

  expect(redirect.origin).toBe(auth.origin);
  expect(redirect.pathname).toBe('/en/auth/sign-in');
  expect(redirect.searchParams.get('returnTo')).toBe(
    target.pathname.endsWith('/home') ? '/home' : `/vault${target.search}`,
  );
}

function trackSignInVaultRequests(page: Page) {
  let signInReceived = false;
  let vaultRequests = 0;
  const markSignIn = (response: Response) => {
    if (response.request().isNavigationRequest() && new URL(response.url()).pathname === '/en/auth/sign-in') {
      signInReceived = true;
    }
  };
  const traceVault = (request: Request) => {
    vaultRequests += Number(signInReceived && new URL(request.url()).pathname.startsWith(vaultApi));
  };

  page.on('response', markSignIn);
  page.on('request', traceVault);

  return () => {
    page.off('response', markSignIn);
    page.off('request', traceVault);

    return { signInReceived, vaultRequests };
  };
}

test(
  'hard reload locks a configured passkey vault with a live session and keeps the workspace URL',
  { tag: '@vault-unlock' },
  async ({ page, browser, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(
      browserName !== 'chromium',
      'Requires a real WebAuthn PRF assertion from a Chromium virtual authenticator',
    );
    // Document checks before sign-out and the return flow use two real account windows.
    test.setTimeout(120_000);

    const { cdp, authenticatorId, credentialIds } = await virtualPasskey(page);
    const email = await signup(page);

    await createAccountPasskey(page, email);

    const signIn = await credentialIds();
    const assertions: string[] = [];

    cdp.on('WebAuthn.credentialAsserted', ({ credential }) => assertions.push(credential.credentialId));

    await setupVault(page);

    await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();

    await saveRecoveryWords(page);

    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    const registered = credentials
      .filter(({ rpId }) => rpId === 'vault.nive.localhost')
      .map(({ credentialId }) => credentialId);

    expect(registered).toHaveLength(1);
    expect(registered).toEqual(signIn);

    await publishLedgerAccount(page, note);

    const url = page.url();
    const unlockUrl = vaultUnlockUrl(url);
    const personal = openPersonal(page);
    const locked = page.getByRole('region', { name: 'Unlock your vault', exact: true });
    const unlock = locked.getByRole('button', { name: 'Use a passkey', exact: true });

    await expectLedgerAccount(page, note);

    expect(assertions).toEqual(registered);

    await page.setViewportSize({ width: 390, height: 844 });

    // Start from a previously configured vault opened with its stored credential.
    await expectAuthenticatedDocument(page, info, url, note, () => page.goto(url));

    await expect(page).toHaveURL(unlockUrl);

    await unlock.click();

    await expectLedgerAccount(page, note);

    const beforeReload = [...registered, ...registered];

    expect(assertions).toEqual(beforeReload);

    const reload = () => cdp.send('Page.reload', { ignoreCache: true });

    await expectAuthenticatedDocument(page, info, url, note, reload);

    await expect(page).toHaveURL(unlockUrl);

    await expect(unlock).toBeEnabled();

    await expect(
      locked.getByText('Your device will ask for your fingerprint, face or PIN.', { exact: true }),
    ).toBeVisible();

    await expect(page.getByRole('navigation', { name: 'Primary navigation', exact: true })).toHaveCount(0);

    await expect(page.locator('app-pin-input')).toHaveCount(0);

    await expect(personal).toHaveCount(0);

    expect(assertions).toEqual(beforeReload);

    await page.evaluate(() => {
      Object.defineProperty(navigator.credentials, 'get', {
        configurable: true,
        value: async () => {
          Reflect.deleteProperty(navigator.credentials, 'get');

          throw new DOMException('Synthetic user cancellation', 'NotAllowedError');
        },
      });
    });

    await unlock.click();

    await expect(
      page.getByRole('status').filter({ hasText: 'You canceled the request. Your vault is still locked.' }),
    ).toBeVisible();

    await expect(page).toHaveURL(unlockUrl);

    await expect(personal).toHaveCount(0);

    expect(assertions).toEqual(beforeReload);

    await unlock.click();

    await expectLedgerAccount(page, note);

    await expect(page).toHaveURL(url);

    expect(assertions).toEqual([...beforeReload, ...registered]);
    const afterUnlock = await credentialIds();

    expect(afterUnlock).toEqual(registered);

    const anonymous = await browser.newContext({ extraHTTPHeaders: authClientHeaders() });

    try {
      const response = await anonymous.request.get(unlockUrl, { maxRedirects: 0 });

      expectSignInRedirect(response.status(), response.headers()['location'], url);
    } finally {
      await anonymous.close();
    }

    await expireSession(email);

    const expired = firstDocument(page, url);
    const finishTrace = trackSignInVaultRequests(page);

    await reload();

    const redirect = await expired;

    expectSignInRedirect(redirect.status(), redirect.headers()['location'], url);

    await expect(page.getByRole('heading', { name: 'Sign-in options', exact: true })).toBeVisible();

    const { signInReceived, vaultRequests } = finishTrace();

    expect(signInReceived).toBe(true);
    expect(vaultRequests).toBe(0);

    await info.attach('denied-document', {
      body: JSON.stringify({ initialStatus: redirect.status(), destination: 'sign-in', vaultRequests }),
      contentType: 'application/json',
    });

    // Separate sign-in traffic by address and pace the vault by its account window.
    await page.context().setExtraHTTPHeaders(authClientHeaders());

    await waitForRequestWindow(14);

    await page.getByRole('link', { name: 'Use your sign-in and vault passkey', exact: true }).click();

    const beforeSignIn = assertions.length;
    const [verified] = await Promise.all([
      page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/auth/passkeys/combined/authentication/verify',
      ),
      page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click(),
    ]);

    expect(verified.status()).toBe(200);
    expect(assertions.slice(beforeSignIn)).toEqual(signIn);

    await expect(page).toHaveURL(url);

    await expectLedgerAccount(page, note);

    expect(assertions.slice(beforeSignIn)).toEqual(registered);

    const beforeHome = assertions.length;

    await page.goto('/en/home');

    await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

    await expect(locked).toHaveCount(0);

    await expect(page.getByRole('heading', { name: 'Unlock your private resources', exact: true })).toHaveCount(0);

    await expect.poll(() => assertions.slice(beforeHome)).toEqual(registered);
  },
);

test(
  'automatically opens a returning Personal vault and preserves its deep link',
  { tag: ['@vault-unlock', '@session'] },
  async ({ page, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');
    const { cdp } = await virtualPasskey(page);

    const email = await signup(page);

    await createAccountPasskey(page, email);

    await setupVault(page);

    await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();

    await saveRecoveryWords(page);

    await publishLedgerAccount(page, note);

    let assertions = 0;

    cdp.on('WebAuthn.credentialAsserted', () => assertions++);
    const personal = surfacePath('vault', '/en/personal#personal-movements');

    await expectAuthenticatedDocument(page, info, personal, note, () => page.goto(personal));

    await expect(page).toHaveURL(/\/en\/personal\/movements#personal-movements$/);

    await expect(page.getByRole('heading', { name: 'Movements', exact: true })).toBeInViewport();

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, note)).toBeVisible();

    expect(assertions).toBe(1);

    await lockPersonalVault(page, { stayInSecurity: true });

    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();

    await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeEnabled();

    await expect(page.getByRole('link', { name: 'Home', exact: true })).toHaveCount(0);

    expect(assertions).toBe(1);

    const home = surfacePath('vault', '/en/home');

    await expectAuthenticatedDocument(page, info, home, note, () => page.goto(home));

    await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

    await expect(page).toHaveURL(home);

    await expect.poll(() => assertions).toBe(2);
  },
);

test(
  'offers one quiet button when the browser refuses a returning passkey',
  { tag: '@vault-unlock' },
  async ({ page, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');

    await virtualPasskey(page);

    const email = await signup(page);

    await createAccountPasskey(page, email);

    await setupVault(page);

    await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();

    await saveRecoveryWords(page);

    await publishLedgerAccount(page, note);

    await page.addInitScript(() => {
      const original = navigator.credentials.get.bind(navigator.credentials);
      let refused = false;

      navigator.credentials.get = async (options) => {
        if (!refused) {
          refused = true;
          document.documentElement.dataset['passkeyRefused'] = 'true';

          throw new DOMException('Synthetic browser refusal', 'NotAllowedError');
        }

        return original(options);
      };
    });

    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto('/es/home');

    const locked = page.getByRole('region', { name: 'Hola de nuevo' });

    await expect(page.locator('html')).toHaveAttribute('data-passkey-refused', 'true');

    await expect(locked.getByRole('button')).toHaveText('Desbloquear');

    await expect(locked.getByRole('link')).toHaveCount(0);

    await expect(locked.getByRole('status')).toHaveCount(0);

    await expect(page.getByRole('link', { name: 'Menú', exact: true })).toHaveCount(0);

    await expect(page.getByRole('main')).toHaveCount(1);

    await captureLockedScreen(page, info, 'after');

    await page.setViewportSize({ width: 320, height: 664 });

    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });

    const unlock = locked.getByRole('button', { name: 'Desbloquear', exact: true });

    await expect(unlock).toBeInViewport();

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);

    expect(scrollWidth).toBe(320);

    await unlock.focus();

    await expect(unlock).toBeFocused();

    await unlock.press('Enter');

    await expect(page.getByRole('heading', { name: 'Inicio', exact: true })).toBeVisible();

    await expect(page).toHaveURL('/es/home');
  },
);

test(
  'offers 12-word recovery after the local passkey is removed and a manual attempt ends',
  { tag: '@vault-unlock' },
  async ({ page, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF and credential removal');
    const { cdp, authenticatorId, credentialIds } = await virtualPasskey(page);

    const email = await signup(page);

    await createAccountPasskey(page, email);

    await setupVault(page);

    await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();

    await saveRecoveryWords(page);

    await publishLedgerAccount(page, note);

    const ids = await credentialIds('vault.nive.localhost');

    expect(ids).toHaveLength(1);

    await cdp.send('WebAuthn.removeCredential', { authenticatorId, credentialId: ids[0] });

    const remaining = await credentialIds('vault.nive.localhost');

    expect(remaining).toHaveLength(0);

    await page.addInitScript(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      let attempts = 0;

      navigator.credentials.get = async (options) => {
        if (!options?.publicKey) {
          return get(options);
        }

        // Dismiss the native chooser if it stays open for the missing credential.
        const dismissal = new AbortController();
        const cancellation = AbortSignal.any(options.signal ? [options.signal, dismissal.signal] : [dismissal.signal]);
        const timer = window.setTimeout(
          () => dismissal.abort(new DOMException('Synthetic chooser dismissal', 'NotAllowedError')),
          1200,
        );

        try {
          const credential = await get({ ...options, signal: cancellation });

          return credential;
        } finally {
          window.clearTimeout(timer);
          document.documentElement.dataset['passkeyAttempts'] = String(++attempts);
        }
      };
    });

    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto('/es/home');

    const locked = page.getByRole('region', { name: 'Hola de nuevo' });
    const unlock = locked.getByRole('button', { name: 'Desbloquear', exact: true });
    const help = locked.getByRole('button', { name: '¿No puedes entrar?', exact: true });
    const words = locked.getByRole('link', { name: 'Usa tus 12 palabras', exact: true });

    await expect(page.locator('html')).toHaveAttribute('data-passkey-attempts', '1');

    await expect(locked.getByRole('button')).toHaveText(['Desbloquear']);

    await expect(locked.getByRole('link')).toHaveCount(0);

    await unlock.click();

    await expect(page.locator('html')).toHaveAttribute('data-passkey-attempts', '2');

    await expect(help).toBeVisible();

    await captureLockedScreen(page, info, 'help-link');

    await help.press('Enter');

    await expect(locked.getByRole('heading', { name: '¿No puedes entrar?' })).toBeFocused();

    await expect(locked.getByRole('link')).toHaveText(['Usa tus 12 palabras', 'Conectar con otro dispositivo']);

    const connect = locked.getByRole('link', { name: 'Conectar con otro dispositivo', exact: true });

    await expect(connect).toHaveAttribute('href', /#another-browser$/);

    const connectUrl = await connect.getAttribute('href');

    await expect(locked.getByRole('button').last()).toHaveText('Cerrar sesión');

    await captureLockedScreen(page, info, 'help-options');

    await page.setViewportSize({ width: 320, height: 664 });

    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);

    expect(scrollWidth).toBe(320);

    await locked.getByRole('button', { name: 'Volver a desbloquear', exact: true }).press('Enter');

    await expect(unlock).toBeFocused();

    await expect(help).toBeInViewport();

    await help.press('Enter');

    await expect(words).toBeInViewport();

    await words.press('Enter');

    await expect(page).toHaveURL(/\/es\/vault\/pairing\?.*#12-words$/);

    await expect(page.getByRole('heading', { name: 'Crea un PIN nuevo', exact: true })).toBeVisible();

    await expect(page.getByLabel('Tus 12 palabras', { exact: true })).toBeVisible();

    await page.goto(new URL(connectUrl!, page.url()).href);

    await expect(
      page.getByText('Entra a Nive en otro navegador y elige «Conectar con otro dispositivo».', { exact: true }),
    ).toBeVisible();
  },
);

test(
  'PIN return opens Home from the standalone unlock route and retains the signed-in session on reload',
  { tag: ['@vault-unlock', '@session'] },
  async ({ page }, info) => {
    await setupPinVault(page);

    await publishLedgerAccount(page, note);

    const unlockUrl = surfacePath('vault', '/es/vault/unlock');
    const home = surfacePath('vault', '/es/home');
    const locked = page.getByRole('region', { name: 'Hola de nuevo' });
    const pin = locked.getByLabel('Tu PIN', { exact: true });

    await page.setViewportSize({ width: 390, height: 844 });

    await expectAuthenticatedDocument(page, info, unlockUrl, note, () => page.goto(unlockUrl));

    await expectAuthenticatedDocument(page, info, unlockUrl, note, () => page.reload());

    await expect(page).toHaveURL(unlockUrl);

    await expect(locked.getByRole('link')).toHaveText('Olvidé mi PIN');

    await expect(locked.getByRole('button')).toHaveCount(0);

    await expect(page.getByRole('link', { name: 'Menú', exact: true })).toHaveCount(0);

    await expect(pin).toHaveAccessibleDescription('6 dígitos');

    await expect(pin).toHaveAttribute('maxlength', '6');

    await captureLockedScreen(page, info, 'pin');

    await pin.fill('04826');

    await expect(pin).toHaveValue('04826');

    await pin.pressSequentially('1');

    await expect(page).toHaveURL(home);

    await expect(page.getByRole('heading', { name: 'Inicio', exact: true })).toBeVisible();

    await expectAuthenticatedDocument(page, info, home, note, () => page.reload());

    await expect(locked).toBeVisible();

    await pin.fill('048261');

    await expect(page).toHaveURL(home);

    await expect(page.getByRole('heading', { name: 'Inicio', exact: true })).toBeVisible();

    await page.getByRole('link', { name: 'Personal', exact: true }).click();

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, note)).toBeVisible();
  },
);

test(
  'shows recovery and linking on a browser without the enrolled vault',
  { tag: '@vault-unlock' },
  async ({ page, browser }) => {
    await setupPinVault(page);

    const storageState = await page.context().storageState();
    const peer = await browser.newContext({
      storageState,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const returning = await peer.newPage();

      await returning.goto(surfacePath('vault', '/en/home'));

      const locked = returning.getByRole('region', { name: 'Welcome back' });

      await expect(locked.getByRole('link')).toHaveText(['Use your 12 words', 'Connect with another device']);

      await expect(locked.getByRole('button')).toHaveText(['Sign out']);

      await expect(returning.getByRole('link', { name: 'Home', exact: true })).toHaveCount(0);

      const words = locked.getByRole('link', { name: 'Use your 12 words', exact: true });

      await words.focus();

      await words.press('Enter');

      await expect(returning.getByRole('heading', { name: 'Recover your vault', exact: true })).toBeVisible();
    } finally {
      await peer.close();
    }
  },
);

test(
  'a session without a configured vault can load setup and ordinary protected pages',
  { tag: ['@vault-setup', '@session'] },
  async ({ page }, info) => {
    await signup(page);

    const url = new URL(vaultPath, page.url()).href;

    await expectAuthenticatedDocument(page, info, url, note, () => page.goto(url));

    await expect(page).toHaveURL(url);

    await expect(page.getByRole('button', { name: 'Set up my vault', exact: true })).toBeVisible();

    await expect(page.getByRole('region', { name: 'Unlock your vault', exact: true })).toHaveCount(0);

    const unsafe = new URL(vaultUnlockUrl(url));

    unsafe.search = new URLSearchParams({
      tenantId: '11111111-1111-4111-8111-111111111111',
      scopeId: '22222222-2222-4222-8222-222222222222',
      objectId: '33333333-3333-4333-8333-333333333333',
      returnTo: 'https://external.example/',
    }).toString();

    await page.goto(unsafe.href);

    await expect(page).toHaveURL(url);

    await expect(page.getByRole('button', { name: 'Set up my vault', exact: true })).toBeVisible();

    await page.goto('/en/home');

    await expect(page).toHaveURL('/en/welcome');

    await expect(page.getByRole('heading', { name: /^(Your plan|Create your vault|Create a PIN)$/ })).toBeVisible();

    await expect(page.getByRole('region', { name: 'Unlock your vault', exact: true })).toHaveCount(0);
  },
);

// Some engines expose only the final navigation response when a worker forwards a redirect.
test(
  'Home redirects expired and anonymous sessions to sign-in with the Home return path',
  { tag: '@session' },
  async ({ page, browser }) => {
    const email = await signup(page);

    const homeUrl = surfacePath('vault', '/en/home');

    await expireSession(email);

    const anonymous = await browser.newContext({ extraHTTPHeaders: authClientHeaders() });

    try {
      await observeHydration(anonymous);

      const visitor = await anonymous.newPage();

      for (const [tab, navigate] of [
        [page, () => page.goto(homeUrl)],
        [visitor, () => visitor.goto(homeUrl)],
      ] as const) {
        await pinSignInOnlyProviders(tab);

        const document = firstDocument(tab, homeUrl);
        const [first] = await Promise.all([document, navigate()]);
        const session = await hydrationSession(tab);

        expectSignInRedirect(first.status(), first.headers()['location'], homeUrl);
        expect(session).toEqual({ status: 200, access: 'anonymous' });

        await expect(tab.getByRole('button', { name: 'Sign in with a passkey', exact: true })).toBeVisible();
      }
    } finally {
      await anonymous.close();
    }
  },
);
