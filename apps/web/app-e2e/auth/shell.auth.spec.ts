import type { Page } from '@playwright/test';

import { expect, openVaultSecurity, test, signup, surfacePath } from './support/fixtures';
import { completeShortPin, saveShortPlan, shortSignup } from './support/short-signup';
import { button, heading, resumeLegacyWelcome } from './support/welcome';

const area = { tag: ['@shell', '@i18n'] };
const widths = [320, 390, 430, 844, 1280];
const labels = {
  en: {
    nav: ['Home', 'Personal', 'Household', 'Menu'],
    menu: 'Menu',
    signOut: 'Sign out',
    skip: 'Skip to content',
    payday: 'How often do you get paid?',
  },
  es: {
    nav: ['Inicio', 'Personal', 'Hogar', 'Menú'],
    menu: 'Menú',
    signOut: 'Cerrar sesión',
    skip: 'Saltar al contenido',
    payday: '¿Cada cuándo recibes tu dinero?',
  },
};

async function assertFrameGeometry(page: Page, singleLine = true) {
  const navigation = page.getByRole('navigation', { name: /^(Primary navigation|Navegación principal)$/ });

  await expect(navigation).toHaveCount(1);

  await expect
    .poll(() =>
      navigation.getByRole('link').evaluateAll(
        (links, checkSingleLine) =>
          links.every((link) => {
            const { width, height } = link.getBoundingClientRect();
            const label = link.querySelector('[data-slot="label"]')!;
            const text = document.createRange();

            text.selectNodeContents(label);

            return (
              width >= 44 &&
              height >= 44 &&
              link.scrollWidth <= link.clientWidth &&
              (!checkSingleLine || text.getClientRects().length === 1)
            );
          }),
        singleLine,
      ),
    )
    .toBe(true);

  const documentScroll = await page.evaluate(() => ({
    top: document.scrollingElement!.scrollTop,
    fits: document.documentElement.scrollWidth <= innerWidth,
    height: document.scrollingElement!.scrollHeight <= innerHeight,
  }));

  expect(documentScroll).toEqual({ top: 0, fits: true, height: true });
}

async function assertPinnedNavigation(page: Page, items: string[]) {
  const main = page.getByRole('main');
  const navigation = page.locator('nav[appUI="navbar"]');

  await main.evaluate((element) => {
    const fixture = document.createElement('div');

    fixture.style.minHeight = '2000px';
    fixture.textContent = 'Synthetic long content';
    element.append(fixture);
  });

  for (const [width, height] of [
    [390, 844],
    [390, 724],
    [390, 844],
    [844, 390],
    [844, 270],
    [844, 390],
  ]) {
    await page.setViewportSize({ width, height });

    await expect(navigation.getByRole('link')).toHaveText(items);

    await expect(navigation.locator('[aria-hidden="true"] svg')).toHaveCount(4);

    await assertFrameGeometry(page);

    const before = await navigation.boundingBox();

    expect(Math.round(before!.y + before!.height)).toBe(height);

    await main.hover();

    await page.mouse.wheel(0, 450);

    await expect.poll(() => main.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

    const after = await navigation.boundingBox();

    expect(after).toEqual(before);

    await main.evaluate((element) => element.scrollTo(0, 0));

    await navigation.hover();

    await page.mouse.wheel(0, 450);

    await expect.poll(() => page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);

    const afterWheel = await navigation.boundingBox();

    expect(afterWheel).toEqual(before);
  }
}

for (const locale of ['en', 'es'] as const) {
  const copy = labels[locale];

  test(`keeps the ${locale} frame usable across sizes and themes`, area, async ({ page }) => {
    const journey = await shortSignup(page, 'pin', locale, false);

    await saveShortPlan(page, journey);

    const main = page.getByRole('main');
    const navigation = page.getByRole('navigation', { name: /^(Primary navigation|Navegación principal)$/ });

    for (const width of widths) {
      await page.setViewportSize({ width, height: 844 });

      await expect(navigation.getByRole('link')).toHaveText(copy.nav);

      await expect(navigation.getByRole('link', { name: copy.nav[0], exact: true })).toHaveAttribute(
        'aria-current',
        'page',
      );

      await expect(page.locator('header[app-topbar]')).toHaveCount(0);

      await assertFrameGeometry(page);
    }

    await expect(page.locator('nav[appUI="navbar"]')).toBeHidden();

    await expect(page.locator('app-sidebar')).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });

    await expect(page.locator('app-sidebar')).toBeHidden();

    await navigation.getByRole('link', { name: copy.menu, exact: true }).press('Enter');

    await expect(page).toHaveURL(`/app/${locale}/menu`);

    await expect(main.getByRole('heading', { name: copy.menu, level: 1 })).toBeFocused();

    await expect(main.getByRole('heading', { level: 1 })).toHaveCount(1);

    await expect(main.getByRole('listitem')).toHaveCount(6);

    await expect(main.getByRole('listitem').last()).toHaveText(copy.signOut);

    await expect(main.getByRole('button', { name: copy.signOut }).locator('.menu-chevron')).toHaveCount(0);

    await page.getByRole('link', { name: copy.skip, exact: true }).press('Enter');

    await expect(main).toBeFocused();

    await expect(navigation.getByRole('link', { name: copy.menu })).toHaveAttribute('aria-current', 'page');

    for (const [colorScheme, root] of [
      ['light', 'app-root:not(.dark)'],
      ['dark', 'app-root.dark'],
    ] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });

      await expect(page.locator(root)).toHaveCount(1);

      await expect(page.locator('[data-theme-transition]')).toHaveCount(0);

      await expect(main.getByRole('heading', { name: copy.menu })).toBeVisible();

      await assertFrameGeometry(page);

      const canvas = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);

      await expect(page.locator('app-shell')).toHaveCSS('background-color', canvas);

      await navigation.getByRole('link', { name: copy.nav[0], exact: true }).click();

      await expect(main.getByRole('heading', { name: copy.nav[0], exact: true })).toBeVisible();

      await expect(page.locator('app-shell')).toHaveCSS('background-color', canvas);

      await navigation.getByRole('link', { name: copy.menu, exact: true }).click();
    }

    await page.setViewportSize({ width: 320, height: 844 });

    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });

    await assertFrameGeometry(page, false);

    const signOut = main.getByRole('button', { name: copy.signOut, exact: true });

    await signOut.scrollIntoViewIfNeeded();

    await expect(signOut).toBeInViewport();

    await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));

    await assertPinnedNavigation(page, copy.nav);

    await main.getByRole('button', { name: copy.signOut, exact: true }).click();

    await expect(page).toHaveURL(surfacePath('vault', `/${locale}/passkey/sign-in`));
  });

  test(`scrolls the ${locale} password sign-up page at short heights`, area, async ({ page }) => {
    const path = surfacePath('auth', `/${locale}/auth/sign-up/password`);

    for (const width of widths) {
      await page.setViewportSize({ width, height: 390 });

      await page.goto(path);

      await expect(page).toHaveURL(path);

      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      await page.mouse.move(width / 2, 200);

      await page.mouse.wheel(0, 1200);

      await expect.poll(() => page.evaluate(() => document.scrollingElement!.scrollTop)).toBeGreaterThan(0);
    }
  });
}

test('locks from Security and returns to the same screen after PIN unlock', area, async ({ page }) => {
  const journey = await shortSignup(page, 'pin', 'en', false);

  await saveShortPlan(page, journey);

  const security = await openVaultSecurity(page);

  const lock = security.getByRole('button', { name: 'Lock now', exact: true });

  await expect(lock.locator('svg')).toHaveCount(0);

  await lock.click();

  await expect(heading(page, 'Welcome back')).toBeFocused();

  await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toHaveCount(0);

  await page.getByLabel('Your PIN', { exact: true }).fill('048261');

  await expect(page).toHaveURL('/app/en/menu/security');

  await expect(heading(page, 'Security')).toBeFocused();

  await expect(page.getByRole('link', { name: 'Menu', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('reaches the vault backup, device linking and passkeys from Security', area, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });

  const journey = await shortSignup(page, 'pin', 'en', false);

  await saveShortPlan(page, journey);

  const main = await openVaultSecurity(page);
  const back = main.getByRole('link', { name: 'Back to security', exact: true });

  await expect(main.getByRole('listitem')).toHaveCount(5);

  const words = main.getByRole('link', { name: 'Your 12 words', exact: true });

  await expect(words).toHaveAccessibleDescription('Backup ready');

  await words.press('Enter');

  await expect(page).toHaveURL('/app/en/vault/words');

  await expect(heading(page, 'Your 12 words')).toBeFocused();

  await expect(main.getByText('Backup ready', { exact: true })).toBeVisible();

  await expect(back).toHaveText('Security');

  await expect(back.locator('svg')).toHaveAttribute('aria-hidden', 'true');

  await expect(back).toHaveCSS('text-decoration-line', 'none');

  await back.press('Enter');

  await expect(heading(page, 'Security')).toBeFocused();

  await main.getByRole('link', { name: 'Devices', exact: true }).press('Enter');

  await expect(page).toHaveURL('/app/en/vault/devices');

  await expect(heading(page, 'Devices')).toBeFocused();

  const linkDevice = main.getByRole('link', { name: 'Link a device', exact: true });

  await expect(linkDevice).toBeInViewport();

  await linkDevice.press('Enter');

  await expect(heading(page, 'Link a device')).toBeVisible();

  await main.getByRole('link', { name: 'Devices', exact: true }).press('Enter');

  await expect(heading(page, 'Devices')).toBeFocused();

  await back.press('Enter');

  await main.getByRole('link', { name: 'PIN and fingerprint or face', exact: true }).press('Enter');

  await expect(page).toHaveURL(/\/en\/vault\/pairing\?.*#vault-local-methods$/);

  const methods = main.getByRole('region', { name: 'Ways to unlock your vault', exact: true });

  await expect(methods.getByRole('heading')).toBeFocused();

  const passkeys = methods.getByRole('link', { name: 'Passkey', exact: true });

  await expect(passkeys).toBeInViewport();

  await passkeys.press('Enter');

  await expect(page).toHaveURL('/app/en/vault/passkeys');

  await expect(heading(page, 'Passkey')).toBeFocused();
});

test('keeps setup and deep-link redirects outside the app frame', area, async ({ page }) => {
  await signup(page);

  await expect(heading(page, 'Create a PIN')).toBeFocused();

  await resumeLegacyWelcome(page);

  await button(page, 'Continue').click();

  await expect(heading(page, 'How often do you get paid?')).toBeFocused();

  for (const locale of ['en', 'es'] as const) {
    for (const [route, returnTo] of [
      ['home', null],
      ['personal', '/personal'],
      ['household', '/household'],
    ] as const) {
      await page.goto(`/app/${locale}/${route}`);

      await expect(page).toHaveURL(
        (url) => url.pathname === `/app/${locale}/welcome` && url.searchParams.get('returnTo') === returnTo,
      );

      await expect(heading(page, labels[locale].payday)).toBeFocused();

      await expect(page.locator('app-sidebar, nav[appUI="navbar"]')).toHaveCount(0);

      await expect(
        page.locator('header[app-topbar]').getByRole('button', { name: labels[locale].signOut }),
      ).toBeVisible();
    }
  }

  const header = page.locator('header[app-topbar]');
  const main = page.getByRole('main');

  await main.evaluate((element) => {
    const fixture = document.createElement('div');

    fixture.style.minHeight = '2000px';
    element.append(fixture);
  });

  for (const width of widths) {
    await page.setViewportSize({ width, height: 390 });

    const before = await header.boundingBox();

    await main.evaluate((element) => element.scrollTo(0, element.scrollHeight));

    await expect.poll(() => main.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

    const after = await header.boundingBox();

    expect(after).toEqual(before);

    expect(after!.y).toBeGreaterThanOrEqual(0);

    await expect(header).toBeInViewport();

    await main.evaluate((element) => element.scrollTo(0, 0));
  }
});

test('keeps the language link and its query focused when Preferences hydrates', area, async ({ page }) => {
  await signup(page);

  await completeShortPin(page, 'en');

  let release!: () => void;
  const hydration = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route('**/main-*.js', async (route) => {
    await hydration;

    await route.continue();
  });

  try {
    await page.goto('/app/en/menu/preferences?source=synthetic', { waitUntil: 'commit' });

    const theme = page.getByRole('button', { name: 'Dark theme' });
    const language = page.getByRole('link', { name: 'Español', exact: true });

    await expect(theme).toBeDisabled();

    await expect(language).toHaveAttribute('href', '/app/es/menu/preferences?source=synthetic');

    await language.focus();

    await expect(language).toBeFocused();

    release();

    await expect(theme).toBeEnabled();

    await expect(language).toBeFocused();

    const geometry = await language.evaluate((element) => {
      const link = element.getBoundingClientRect();
      const current = element.closest('nav')!.querySelector('[aria-current="true"]')!;
      const selected = current.getBoundingClientRect();

      return {
        usable: link.width >= 44 && link.height >= 44,
        equalOptions: Math.abs(link.width - selected.width) < 1 && link.height === selected.height,
        underline: getComputedStyle(element).textDecorationLine,
        distinctSelection: getComputedStyle(element).backgroundColor !== getComputedStyle(current).backgroundColor,
      };
    });

    expect(geometry).toEqual({ usable: true, equalOptions: true, underline: 'none', distinctSelection: true });

    await expect(language).not.toHaveCSS('outline-width', '0px');

    await expect(page.locator('app-language-switcher nav > svg[aria-hidden="true"]')).toHaveCount(1);

    await expect(page.locator('app-language-switcher [aria-current="true"]')).toHaveText('English');

    await language.press('Enter');

    await expect(page).toHaveURL('/app/es/menu/preferences?source=synthetic');

    await expect(page.locator('app-language-switcher [aria-current="true"]')).toHaveText('Español');
  } finally {
    release();
  }
});
