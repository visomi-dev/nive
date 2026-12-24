import type { Page, TestInfo } from '@playwright/test';

import { expect, test, signup, openAccount, surfacePath } from './support/fixtures';
import { resumeLegacyWelcome } from './support/welcome';

const area = { tag: ['@shell', '@i18n'] };

function observeMenuTransition(element: Element) {
  // Resolve the starting style before changing the theme class.
  void getComputedStyle(element).backgroundColor;
  let result:
    { duration: EffectTiming['duration']; easing: EffectTiming['easing']; interpolatesColor: boolean } | undefined;

  // WebKit can deliver transitionrun after the theme transition marker is cleared.
  const observer = new MutationObserver(() => {
    const animation = element
      .getAnimations()
      .find((value) => value instanceof CSSTransition && value.transitionProperty === 'background-color');

    if (!animation?.effect) {
      return;
    }

    observer.disconnect();

    const timing = animation.effect.getTiming();

    animation.pause();

    const [start, middle, end] = [0, 200, 399].map((time) => {
      animation.currentTime = time;

      return getComputedStyle(element).backgroundColor;
    });

    animation.finish();

    result = {
      duration: timing.duration,
      easing: timing.easing,
      interpolatesColor: middle !== start && middle !== end,
    };
  });

  observer.observe(element.closest('app-root')!, { attributeFilter: ['class'] });

  return { sample: () => result, disconnect: () => observer.disconnect() };
}

test('animates an open mobile menu when the system theme changes', area, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });

  await signup(page);

  await page.goto('/en/home');

  await expect(page).toHaveURL('/en/welcome');

  await page.locator('nav[appUI="navbar"]').getByRole('button', { name: 'Menu', exact: true }).click();

  const dialog = page.getByRole('dialog').and(page.locator('#mobile-navigation'));

  await expect(dialog).toBeVisible();

  for (const colorScheme of ['dark', 'light'] as const) {
    const transition = await dialog.evaluateHandle(observeMenuTransition);

    try {
      await page.emulateMedia({ colorScheme });

      await expect
        .poll(() => transition.evaluate((probe) => probe.sample()))
        .toEqual({ duration: 400, easing: 'ease-in-out', interpolatesColor: true });
    } finally {
      await transition.evaluate((probe) => probe.disconnect());

      await transition.dispose();
    }

    await expect(page.locator('[data-theme-transition]')).toHaveCount(0);

    await expect(dialog).toBeVisible();
  }

  await page.keyboard.press('Escape');

  await expect(dialog).toBeHidden();
});

async function checkMobilePosition(page: Page, width: number): Promise<void> {
  if (width >= 1024) {
    return;
  }

  const bounds = await page.locator('nav[appUI="navbar"]').boundingBox();
  const height = await page.evaluate(() => innerHeight);

  expect(Math.round(bounds!.y + bounds!.height)).toBe(height);
}

async function checkHeaderLanguage(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);

  const language = page.locator('[data-language-switcher]');
  const geometry = await language.evaluate((element) => {
    const link = element.getBoundingClientRect();
    const current = element.closest('nav')!.querySelector('[aria-current="true"]')!;
    const selected = current.getBoundingClientRect();
    const style = getComputedStyle(element);

    return {
      usable: link.width >= 44 && link.height >= 44,
      equalOptions: Math.abs(link.width - selected.width) < 1 && link.height === selected.height,
      underline: style.textDecorationLine,
      distinctSelection: style.backgroundColor !== getComputedStyle(current).backgroundColor,
    };
  });

  expect(geometry).toEqual({ usable: true, equalOptions: true, underline: 'none', distinctSelection: true });

  await language.focus();

  await expect(language).toBeFocused();

  const focus = await language.evaluate((element) => getComputedStyle(element).outlineWidth);

  expect(focus).not.toBe('0px');
}

async function checkMobileViewport(page: Page, width: number, route: string): Promise<void> {
  if (width >= 1024 || route !== 'home') {
    return;
  }

  const height = width === 844 ? 390 : 844;
  const navbar = page.locator('nav[appUI="navbar"]');

  for (const visibleHeight of [height, height - 120, height]) {
    await page.setViewportSize({ width, height: visibleHeight });

    await checkMobilePosition(page, width);

    const bounds = await navbar.boundingBox();

    await navbar.hover();

    await page.mouse.wheel(0, 600);

    await expect.poll(() => page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);

    const after = await navbar.boundingBox();

    expect(after?.y).toBe(bounds?.y);
  }
}

async function checkNavigation(page: Page, locale: string, width: number, info: TestInfo): Promise<void> {
  const navbar = page.locator('nav[appUI="navbar"]');
  const dialog = page.getByRole('dialog');

  if (width < 1024) {
    const labels =
      locale === 'en' ? ['Home', 'Personal', 'Household', 'Vault'] : ['Inicio', 'Personal', 'Hogar', 'Bóveda'];

    await expect(navbar.getByRole('link')).toHaveText(labels);

    await expect(navbar.getByRole('button')).toHaveText(locale === 'en' ? 'Menu' : 'Menú');

    await expect(navbar.locator('[aria-current="page"]')).toHaveCount(0);

    await expect(navbar.locator('svg[aria-hidden="true"]')).toHaveCount(5);

    await page.evaluate(() => document.fonts.ready);

    const usable = await navbar.locator('a, button').evaluateAll((items) =>
      items.every((item) => {
        const bounds = item.getBoundingClientRect();
        const label = item.querySelector('span')!;
        const range = document.createRange();

        range.selectNodeContents(label);

        return (
          bounds.width >= 44 &&
          bounds.height >= 44 &&
          range.getClientRects().length === 1 &&
          label.offsetWidth <= bounds.width
        );
      }),
    );

    expect(usable).toBe(true);

    const menu = navbar.getByRole('button');

    await menu.focus();

    await page.keyboard.press('Enter');

    await expect(dialog).toBeVisible();

    await expect(dialog.getByRole('button', { name: /Close navigation|Cerrar navegación/ })).toBeFocused();

    await page.keyboard.press('Tab');

    await expect(dialog.getByRole('link').first()).toBeFocused();

    await page.keyboard.press('Shift+Tab');

    await expect(dialog.getByRole('button', { name: /Close navigation|Cerrar navegación/ })).toBeFocused();

    await page.screenshot({ path: info.outputPath('mobile-menu.png'), animations: 'disabled' });

    await page.keyboard.press('Escape');

    await expect(dialog).toBeHidden();

    await expect(menu).toBeFocused();

    await menu.click();

    const account = await openAccount(page);

    await account.getByRole('link', { name: locale === 'en' ? 'Account' : 'Cuenta', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('app', `/${locale}/account`));

    await expect(dialog).toBeHidden();

    await page.goto(surfacePath('vault', `/${locale}/home`));

    await expect(page).toHaveURL(surfacePath('vault', `/${locale}/welcome`));

    await menu.click();

    await expect(dialog).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 844 });

    await expect(dialog).toBeHidden();

    await expect(page.locator('app-sidebar')).toBeVisible();

    await page.setViewportSize({ width, height: 844 });

    await menu.click();

    const exit = await openAccount(page);

    await exit.getByRole('button', { name: /Sign out|Cerrar sesión/ }).click();
  } else {
    await expect(navbar).toBeHidden();

    const exit = await openAccount(page);

    await exit.getByRole('button', { name: /Sign out|Cerrar sesión/ }).click();
  }
}

for (const locale of ['en', 'es']) {
  for (const width of [320, 390, 430, 844, 1280]) {
    test(
      `${locale} shell at ${width}px keeps its header visible and navigation reachable`,
      area,
      async ({ page }, info) => {
        await page.setViewportSize({ width, height: width === 844 ? 390 : 844 });

        await page.emulateMedia({ colorScheme: width === 390 || width === 1280 ? 'dark' : 'light' });

        await signup(page);

        await expect(page.getByRole('heading', { name: 'Create a PIN', exact: true })).toBeFocused();

        await resumeLegacyWelcome(page);

        await page.getByRole('button', { name: 'Continue', exact: true }).click();

        await expect(page.getByRole('heading', { name: 'How often do you get paid?' })).toBeFocused();

        for (const route of ['home', 'personal', 'household', 'home']) {
          await page.goto(`/${locale}/${route}`);

          await expect(page).toHaveURL(
            (url) =>
              url.pathname === `/${locale}/welcome` &&
              url.searchParams.get('returnTo') === (route === 'home' ? null : `/${route}`),
          );

          const main = page.getByRole('main');
          const header = page.locator('header[app-topbar]');

          await expect(
            main.getByRole('heading', {
              name: locale === 'en' ? 'How often do you get paid?' : '¿Cada cuándo recibes tu dinero?',
              exact: true,
            }),
          ).toBeFocused();

          await expect(page.locator('[data-language-switcher]')).toHaveText(locale === 'en' ? 'Español' : 'English');

          await expect(page.locator('app-language-switcher nav > svg[aria-hidden="true"]')).toHaveCount(1);

          await expect(page.locator('app-language-switcher [aria-current="true"]')).toHaveText(
            locale === 'en' ? 'English' : 'Español',
          );

          await checkHeaderLanguage(page);

          const initial = await header.boundingBox();

          await checkMobileViewport(page, width, route);

          await main.evaluate((element) => {
            const fixture = document.createElement('div');

            fixture.setAttribute('data-scroll-fixture', '');
            fixture.style.minHeight = '2000px';
            fixture.textContent = 'Synthetic long content';
            element.append(fixture);
          });

          await main.hover();

          await page.mouse.wheel(0, 1200);

          await expect.poll(() => main.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

          const after = await header.boundingBox();
          const documentScroll = await page.evaluate(() => ({
            top: document.scrollingElement!.scrollTop,
            fits: document.documentElement.scrollWidth <= innerWidth,
            height: document.scrollingElement!.scrollHeight <= innerHeight,
          }));

          expect(after?.y).toBe(initial?.y);
          expect(after!.y).toBeGreaterThanOrEqual(0);
          expect(documentScroll).toEqual({ top: 0, fits: true, height: true });

          await checkMobilePosition(page, width);

          await main.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
          });

          await expect(header).toBeInViewport();

          await page.screenshot({ path: info.outputPath(`${route}-scrolled.png`), animations: 'disabled' });
        }

        await checkNavigation(page, locale, width, info);

        await expect(page).toHaveURL(
          (url) => url.hostname === 'auth.nive.localhost' && url.pathname === `/${locale}/auth/sign-in`,
        );

        await page.setViewportSize({ width, height: 390 });

        await page.goto(surfacePath('auth', `/${locale}/auth/sign-up/password`));

        await page.mouse.move(width / 2, 200);

        await page.mouse.wheel(0, 1200);

        await expect.poll(() => page.evaluate(() => document.scrollingElement!.scrollTop)).toBeGreaterThan(0);
      },
    );
  }
}

test('keeps the language link focused when Vault hydrates', area, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });

  await signup(page);

  let release!: () => void;
  let finishDiscovery!: () => void;
  const hydration = new Promise<void>((resolve) => {
    release = resolve;
  });
  const discovery = new Promise<void>((resolve) => {
    finishDiscovery = resolve;
  });

  await page.route('**/main-*.js', async (route) => {
    await hydration;

    await route.continue();
  });

  await page.route('**/api/vault/workspaces?*', async (route) => {
    await discovery;

    await route.continue();
  });

  try {
    await page.goto('/en/vault', { waitUntil: 'commit' });

    const theme = page.locator('header [data-theme-switcher]');
    const language = page.getByRole('link', { name: 'Español', exact: true });

    await expect(theme).toBeDisabled();

    await language.focus();

    await expect(language).toBeFocused();

    release();

    await expect(theme).toBeEnabled();

    await expect(language).toBeFocused();

    finishDiscovery();

    await expect(page).toHaveURL('/en/vault');

    await expect(page.getByRole('button', { name: 'Set up my vault', exact: true })).toBeVisible();

    await expect(language).toBeFocused();
  } finally {
    release();
    finishDiscovery();
  }
});
