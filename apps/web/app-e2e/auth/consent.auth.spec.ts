import { expect, signup, test, surfacePath } from './support/fixtures';
import { openPasswordSignIn } from './support/sign-in-providers';

import { browserConsentKey, browserPrivacyCopy } from '@visomi-stack/web-shared-observability';

test(
  'opens the public privacy policy without enabling vault capture',
  { tag: ['@consent', '@telemetry'] },
  async ({ page, baseURL }) => {
    const sent: string[] = [];
    const main = new URL(baseURL!);

    main.hostname = 'www.nive.localhost';

    await page.addInitScript((key) => localStorage.setItem(key, 'accept:0-0-0-1'), browserConsentKey);

    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;

      if (path.startsWith('/telemetry/')) {
        sent.push(path);
      }
    });

    await page.setViewportSize({ width: 1680, height: 900 });

    await signup(page);

    await page.goto('/app/en/menu/help');

    const policy = page.getByRole('main').getByRole('link', {
      name: browserPrivacyCopy.en.privacy,
      exact: true,
    });

    await expect(policy).toHaveAttribute('href', new URL('/en/privacy/', main).href);

    await expect(page.getByRole('region', { name: browserPrivacyCopy.en.title })).toHaveCount(0);

    expect(sent).toEqual([]);
  },
);

test(
  'keeps narrow Spanish sign-in controls usable and links to the public privacy policy',
  {
    tag: ['@consent', '@i18n'],
  },
  async ({ page, baseURL }) => {
    const publicOrigin = new URL(baseURL!);

    publicOrigin.hostname = 'www.nive.localhost';

    await page.setViewportSize({ width: 280, height: 520 });

    await page.emulateMedia({ colorScheme: 'dark' });

    await page.goto(surfacePath('auth', '/app/es/auth/sign-in'));

    await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

    await expect(page.locator('[data-theme-switcher]')).toBeEnabled();

    await openPasswordSignIn(page, 'es');

    await expect(page).toHaveURL(
      (url) => url.hostname === 'www.nive.localhost' && url.pathname === '/app/es/auth/sign-in/password',
    );

    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();

    const email = page.locator('#password-email');
    const password = page.locator('#account-password');
    const submit = page.locator('form button[type="submit"]');
    const privacy = page.getByRole('main').getByRole('link', { name: 'Privacidad', exact: true });

    await expect(page.getByRole('link', { name: 'Privacidad', exact: true })).toHaveCount(1);

    await email.focus();

    await page.keyboard.press('Tab');

    await expect(password).toBeFocused();

    await page.setViewportSize({ width: 280, height: 360 });

    await expect(password).toBeFocused();

    await password.scrollIntoViewIfNeeded();

    await expect(password).toBeInViewport({ ratio: 1 });

    await submit.scrollIntoViewIfNeeded();

    await expect(submit).toBeInViewport({ ratio: 1 });

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);

    expect(scrollWidth).toBeLessThanOrEqual(280);

    await expect(privacy).toHaveAttribute('href', new URL('/es/privacy/', publicOrigin).href);

    await privacy.press('Enter');

    await expect(page).toHaveURL(new URL('/es/privacy/', publicOrigin).href);
  },
);

test(
  'collects site visits after consent and keeps app pages quiet',
  {
    tag: ['@consent', '@telemetry'],
  },
  async ({ page, context, baseURL }) => {
    const main = new URL(baseURL!);
    const former = new URL(main);

    former.hostname = 'vault.nive.localhost';

    const site = await context.newPage();
    const marker = 'SYNTHETIC_PUBLIC_VISIT_QUERY';
    const requests: string[] = [];

    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;

      if (path.startsWith('/telemetry/')) {
        requests.push(path);
      }
    });

    await page.goto('/app/es/passkey/sign-in');

    await site.goto(new URL('/en/privacy/', main).href);

    await site.getByRole('button', { name: browserPrivacyCopy.en.accept, exact: true }).click();

    const consent = await site.evaluate((key) => localStorage.getItem(key), browserConsentKey);

    expect(consent).toMatch(/^accept:/);

    const visit = site.waitForResponse((response) => new URL(response.url()).pathname === '/telemetry/visits');

    await site.goto(new URL(`/en/docs/?synthetic=${marker}#${marker}`, main).href);

    const response = await visit;
    const headers = await response.request().allHeaders();

    expect(response.status()).toBe(204);
    expect(response.request().postDataJSON()).toEqual({ page: 'docs', locale: 'en' });
    expect(headers).not.toHaveProperty('cookie');
    expect(headers).not.toHaveProperty('referer');
    const wrongOrigin = await site.request.post(new URL('/telemetry/visits', main).href, {
      data: { page: 'docs', locale: 'en' },
      headers: { origin: former.origin },
    });

    expect(wrongOrigin.status()).toBe(403);

    await page.reload();

    await expect(page.getByRole('heading', { name: 'Entra a Nive' })).toBeVisible();

    const choice = await page.evaluate((key) => localStorage.getItem(key), browserConsentKey);

    expect(choice).toBe(consent);
    expect(requests).toEqual([]);
  },
);
