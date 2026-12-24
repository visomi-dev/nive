import type { Page, TestInfo } from '@playwright/test';

import { expect, openAccount, signup, test, surfacePath } from './support/fixtures';
import { setupPersonalVault } from './support/ledger';
import { pin, resumeLegacyWelcome } from './support/welcome';

import { browserConsentKey, browserPrivacyCopy } from '@visomi-stack/web-shared-observability';

async function capture(page: Page, info: TestInfo, filename: string) {
  if (!(info.project.name === 'auth-chromium')) {
    return;
  }

  await page.evaluate(() => document.fonts.ready);

  await page.screenshot({ path: info.outputPath(filename), animations: 'disabled' });
}

test(
  'keeps the continuous shell, compact navigation and nested account destinations keyboard accessible',
  { tag: '@devices' },
  async ({ page, baseURL }, info) => {
    await page.setViewportSize({ width: 1680, height: 900 });

    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });

    await page.addInitScript((key) => localStorage.setItem(key, 'reject'), browserConsentKey);

    const email = await signup(page);

    await resumeLegacyWelcome(page);

    const sidebar = page.locator('app-sidebar');
    const navigation = sidebar.getByRole('navigation', { name: 'Primary navigation' });
    const brand = page.getByRole('link', { name: 'Nive', exact: true });
    const panel = page.locator('[data-slot="shell-panel"]');
    const main = page.getByRole('main');
    const header = page.locator('header[app-topbar]');
    const accountTrigger = page.getByRole('button', { name: 'Account menu' });
    const account = page.locator('#workspace-account-popover');
    const policy = browserPrivacyCopy.en.privacyPolicy;
    const privacy = sidebar.getByRole('link', { name: policy, exact: true });
    const collapse = page.getByRole('button', { name: 'Collapse sidebar' });
    const expand = page.getByRole('button', { name: 'Expand sidebar' });
    const vault = navigation.getByRole('link', { name: 'Vault' });

    await expect(brand).toHaveCount(1);

    await expect(brand).toHaveAttribute('href', '/en/home');

    await expect(navigation.getByRole('link')).toHaveText(['Home', 'Personal finances', 'Household', 'Vault']);

    await main.getByRole('button', { name: 'Continue', exact: true }).click();

    await expect(main.getByRole('heading', { name: 'How often do you get paid?' })).toBeFocused();

    await brand.click();

    await expect(page).toHaveURL('/en/welcome');

    await expect(main.getByRole('heading', { name: 'How often do you get paid?' })).toBeFocused();

    await vault.click();

    await expect(page).toHaveURL('/en/vault');

    await expect(main.getByRole('button', { name: 'Set up my vault' })).toBeVisible();

    await expect(vault).toHaveAttribute('aria-current', 'page');

    await expect(panel).toHaveCSS('border-radius', '0px');

    await expect(panel).toHaveCSS('border-top-width', '0px');

    await expect(panel).toHaveCSS('box-shadow', 'none');

    await expect(main.getByRole('link', { name: policy, exact: true })).toHaveCount(0);

    await expect(page.getByRole('link', { name: policy, exact: true })).toHaveCount(1);

    const policyUrl = new URL('/en/privacy/', baseURL);

    policyUrl.hostname = 'www.nive.localhost';

    await expect(privacy).toHaveAttribute('href', policyUrl.href);

    await main.evaluate((element) => {
      const fixture = document.createElement('div');

      fixture.setAttribute('data-scroll-fixture', '');
      fixture.setAttribute('aria-hidden', 'true');
      fixture.style.minHeight = '2000px';
      element.append(fixture);
    });

    await expect
      .poll(() =>
        main.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const content = element.querySelector('[data-slot="page-content"]')!.getBoundingClientRect();
          const rail = document.querySelector('app-sidebar')!.getBoundingClientRect();

          return {
            meetsRail: Math.abs(bounds.left - rail.right) < 1,
            meetsViewport: Math.abs(bounds.right - innerWidth) < 1,
            centeredContent: content.left > bounds.left && content.right < bounds.right,
            scrollable: element.scrollHeight > element.clientHeight,
          };
        }),
      )
      .toEqual({ meetsRail: true, meetsViewport: true, centeredContent: true, scrollable: true });

    const beforeScroll = await header.boundingBox();

    await main.evaluate((element) => element.scrollTo({ top: 350, behavior: 'instant' }));

    await expect.poll(() => main.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

    const afterScroll = await header.boundingBox();
    const documentScroll = await page.evaluate(() => document.scrollingElement!.scrollTop);

    expect(afterScroll).toEqual(beforeScroll);
    expect(documentScroll).toBe(0);

    await main.evaluate((element) => {
      element.scrollTo({ top: 0, behavior: 'instant' });
      element.querySelector('[data-scroll-fixture]')?.remove();
    });

    await capture(page, info, 'shell-desktop-expanded-en.png');

    await accountTrigger.press('Enter');

    await expect(account).toBeVisible();

    await expect(accountTrigger).toHaveAccessibleDescription(email);

    await capture(page, info, 'shell-desktop-expanded-account-light-en.png');

    await page.keyboard.press('Escape');

    await expect(account).toBeHidden();

    const workspace = navigation.locator('summary');

    await workspace.press('Enter');

    await expect(vault).toBeHidden();

    await workspace.press('Enter');

    await expect(vault).toBeVisible();

    await collapse.press('Enter');

    await expect(expand).toHaveAttribute('aria-expanded', 'false');

    await expect(expand).toBeFocused();

    await expect(brand).toHaveCount(1);

    await expect(sidebar).toHaveCSS('width', '72px');

    await expect(vault).toHaveAttribute('title', 'Vault');

    await expect(vault.getByText('Vault')).toHaveCSS('position', 'absolute');

    await expect(vault.locator('svg')).toBeVisible();

    await capture(page, info, 'shell-desktop-compact-en.png');

    await accountTrigger.press('Enter');

    await expect(account).toBeVisible();

    await expect(account).toHaveCSS('border-top-width', '1px');

    await expect(account).not.toHaveCSS('box-shadow', 'none');

    await expect(accountTrigger).toHaveAttribute('aria-expanded', 'true');

    await expect(account.getByText(email, { exact: true })).toHaveCount(0);

    await expect(account.locator('[appUI="avatar"]')).toHaveCount(0);

    await expect(accountTrigger).toHaveAccessibleDescription(email);

    const actions = account.locator('nav > a, nav > details > summary, :scope > div > button');

    await expect(actions).toHaveText(['Account', 'Security', 'Security settings', 'Settings', 'Sign out']);

    await expect(actions.locator('[data-slot="icon"]')).toHaveCount(5);

    await expect(actions.filter({ hasText: 'Security settings' })).toHaveCSS('list-style-type', 'none');

    await expect(account.getByRole('button').last()).toHaveText('Sign out');

    await page.emulateMedia({ colorScheme: 'dark' });

    await capture(page, info, 'shell-desktop-compact-account-dark-en.png');

    await page.emulateMedia({ colorScheme: 'light' });

    await page.keyboard.press('Tab');

    await expect(account.getByRole('link', { name: 'Account', exact: true })).toBeFocused();

    await account
      .locator('summary')
      .filter({ hasText: /^Settings$/ })
      .press('Enter');

    await page.keyboard.press('Tab');

    const settingsPrivacy = account.getByRole('link', { name: browserPrivacyCopy.en.privacy, exact: true });

    await expect(settingsPrivacy).toBeFocused();

    await expect(settingsPrivacy).toHaveAttribute('href', policyUrl.href);

    await page.keyboard.press('Escape');

    await expect(account).toBeHidden();

    await expect(accountTrigger).toBeFocused();

    await page.keyboard.press('Tab');

    await expect(privacy).toBeFocused();

    await expect(privacy).toHaveAttribute('title', policy);

    await expect(privacy.getByText(policy)).toHaveCSS('position', 'absolute');

    await expand.press('Enter');

    await expect(sidebar).toHaveCSS('width', '272px');

    await openAccount(page);

    await account.locator('summary').filter({ hasText: 'Security settings' }).press('Enter');

    const desktopSessions = account.getByRole('link', { name: 'Sessions', exact: true });

    await expect(desktopSessions).toHaveAttribute('href', surfacePath('app', '/en/security/sessions'));

    await desktopSessions.press('Enter');

    await expect(page).toHaveURL(surfacePath('app', '/en/security/sessions'));

    await expect(account).toBeHidden();

    const security = page.getByRole('link', { name: 'Security', exact: true });

    await expect(security).toHaveAttribute('aria-current', 'page');

    await expect(security).toHaveClass(/bg-zinc-200/);

    await page.setViewportSize({ width: 390, height: 844 });

    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });

    await page.getByRole('link', { name: 'Español', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('app', '/es/security/sessions'));

    await page.setViewportSize({ width: 1680, height: 900 });

    await page.getByRole('link', { name: 'Abre Nive', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('vault', '/es/welcome'));

    await expect(main.getByRole('heading', { name: '¿Cada cuándo recibes tu dinero?', exact: true })).toBeFocused();

    await page.setViewportSize({ width: 390, height: 844 });

    await expect(brand).toHaveCount(1);

    await expect(brand).toHaveAttribute('href', '/es/home');

    await expect(page.getByRole('button', { name: 'Contraer menú lateral' })).toHaveCount(0);

    const drawer = page.locator('#mobile-navigation');
    const menu = page.getByRole('button', { name: 'Menú', exact: true });

    await menu.press('Enter');

    await expect(drawer).toBeVisible();

    await expect(drawer.getByRole('link', { name: 'Nive' })).toBeVisible();

    await expect(page.locator('header[app-topbar] .mobile-brand')).toBeHidden();

    await expect(brand).toHaveCount(1);

    await expect(drawer).toHaveCSS('width', '390px');

    const mobilePolicy = browserPrivacyCopy.es.privacyPolicy;

    await expect(page.getByRole('link', { name: mobilePolicy, exact: true })).toHaveCount(1);

    const disclosure = drawer.locator('footer > details');
    const summary = disclosure.locator(':scope > summary');
    const accountLink = disclosure.getByRole('link', { name: 'Cuenta', exact: true });
    const mobilePrivacy = drawer.getByRole('link', { name: mobilePolicy, exact: true });
    const backgrounds = new Set<string>();

    await expect(summary).toHaveCSS('list-style-type', 'none');

    for (const { colorScheme, theme } of [
      { colorScheme: 'light', theme: 'app-root:not(.dark)' },
      { colorScheme: 'dark', theme: 'app-root.dark' },
    ] as const) {
      await page.emulateMedia({ colorScheme });

      // Media emulation can finish before the app applies the new theme.
      await expect(page.locator(theme)).toHaveCount(1);

      await expect(accountLink).toBeHidden();

      await expect(disclosure).toHaveCSS('border-top-width', '0px');

      await expect(disclosure).toHaveCSS('box-shadow', 'none');

      await expect
        .poll(() =>
          drawer
            .or(disclosure)
            .evaluateAll((elements) =>
              elements
                .flatMap((element) => element.getAnimations())
                .some(
                  (animation) =>
                    animation instanceof CSSTransition && animation.transitionProperty === 'background-color',
                ),
            ),
        )
        .toBe(false);

      const background = await drawer.evaluate((element) => getComputedStyle(element).backgroundColor);
      const disclosureBackground = await disclosure.evaluate((element) => getComputedStyle(element).backgroundColor);

      expect(disclosureBackground).not.toBe(background);

      backgrounds.add(disclosureBackground);

      await drawer.getByRole('link', { name: 'Bóveda' }).focus();

      await page.keyboard.press('Tab');

      await expect(summary).toBeFocused();

      await expect(summary).toHaveCSS('outline-width', '2px');

      await capture(page, info, `shell-mobile-account-${colorScheme}-closed-es.png`);

      await page.keyboard.press('Enter');

      await expect(accountLink).toBeVisible();

      await expect(disclosure).toHaveCSS('border-top-width', '0px');

      await expect(disclosure).toHaveCSS('box-shadow', 'none');

      await capture(page, info, `shell-mobile-account-${colorScheme}-open-es.png`);

      const securitySettings = drawer.getByText('Configuración de seguridad', { exact: true });

      await securitySettings.click();

      await expect(drawer.getByRole('link', { name: 'Sesiones', exact: true })).toHaveAttribute(
        'href',
        surfacePath('app', '/es/security/sessions'),
      );

      await capture(page, info, `shell-mobile-account-${colorScheme}-nested-es.png`);

      await securitySettings.click();

      await summary.focus();

      await page.keyboard.press('Enter');

      await expect(accountLink).toBeHidden();
    }

    expect(backgrounds.size).toBe(2);

    await expect(mobilePrivacy).toHaveAttribute('href', new URL('/es/privacy/', policyUrl).href);

    await summary.focus();

    await page.keyboard.press('Tab');

    await expect(mobilePrivacy).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(drawer).toBeHidden();

    await expect(menu).toBeFocused();

    await menu.press('Enter');

    await summary.press('Enter');

    await disclosure.getByText('Configuración de seguridad', { exact: true }).click();

    await drawer.getByRole('link', { name: 'Sesiones', exact: true }).press('Enter');

    await expect(page).toHaveURL(surfacePath('app', '/es/security/sessions'));

    await expect(page.getByRole('link', { name: 'Seguridad', exact: true })).toHaveAttribute('aria-current', 'page');
  },
);

test(
  'opens Personal finances from the localized Home page with the keyboard',
  { tag: '@devices' },
  async ({ page }, info) => {
    await page.setViewportSize({ width: 1366, height: 900 });

    await signup(page);

    await resumeLegacyWelcome(page);

    const main = page.getByRole('main');

    await main.getByRole('button', { name: 'Continue', exact: true }).click();

    await expect(main.getByRole('heading', { name: 'How often do you get paid?' })).toBeFocused();

    await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

    await setupPersonalVault(page, 'pin');

    await page.locator('app-sidebar').getByRole('link', { name: 'Home', exact: true }).click();

    await expect(main.getByRole('link', { name: 'Resume setup' })).toBeVisible();

    await expect(main.getByRole('heading', { level: 1 })).toHaveText('Home');

    await expect(main.getByText('Here’s where your money stands today.')).toBeVisible();

    await capture(page, info, 'home-desktop-en.png');

    await page.setViewportSize({ width: 320, height: 750 });

    await page.emulateMedia({ colorScheme: 'dark' });

    await page.getByRole('link', { name: 'Español', exact: true }).click();

    await expect(page).toHaveURL(/\/es\/home$/);

    const locked = main.getByRole('region', { name: 'Hola de nuevo', exact: true });

    await locked.getByLabel('Tu PIN', { exact: true }).fill(pin);

    await expect(main.getByRole('heading', { level: 1 })).toHaveText('Inicio');

    const personal = main.getByRole('link', { name: 'Finanzas personales', exact: true });

    await expect(personal).toHaveAttribute('href', '/es/personal');

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);

    expect(scrollWidth).toBeLessThanOrEqual(320);

    await capture(page, info, 'home-mobile-es.png');

    await personal.press('Enter');

    await expect(page).toHaveURL(/\/es\/personal$/);

    await expect(main.getByRole('heading', { level: 1, name: 'Finanzas personales' })).toBeFocused();
  },
);

test(
  'focuses Personal finances after its navigation link is activated before hydration',
  { tag: '@devices' },
  async ({ page }) => {
    await signup(page);

    await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

    await setupPersonalVault(page, 'pin');

    let release!: () => void;
    const hydration = new Promise<void>((resolve) => {
      release = resolve;
    });

    await page.route('**/es/main-*.js', async (route) => {
      await hydration;

      await route.continue();
    });

    try {
      await page.setViewportSize({ width: 320, height: 750 });

      await page.emulateMedia({ colorScheme: 'dark' });

      await page.goto('/es/vault', { waitUntil: 'commit' });

      const theme = page.locator('header [data-theme-switcher]');
      const main = page.getByRole('main');

      await expect(theme).toBeDisabled();

      await page
        .getByRole('navigation', { name: 'Navegación principal', exact: true })
        .getByRole('link', { name: 'Personal', exact: true })
        .press('Enter');

      await expect(page).toHaveURL('/es/personal');

      await expect(main.getByRole('img', { name: 'Nive', exact: true })).toBeVisible();

      await expect(main.getByRole('heading', { level: 1, name: 'Finanzas personales' })).toHaveCount(0);

      release();

      await expect(main.getByRole('heading', { name: 'Hola de nuevo', exact: true })).toBeFocused();

      await main.getByLabel('Tu PIN', { exact: true }).fill(pin);

      await expect(main.getByRole('heading', { level: 1, name: 'Finanzas personales' })).toBeFocused();
    } finally {
      release();
    }
  },
);

test(
  'switches the marketing website language with compact localized links',
  { tag: '@devices' },
  async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 768, height: 850 });

    const query = '?source=language-test';
    const main = new URL(baseURL!);

    main.hostname = 'www.nive.localhost';

    await page.goto(new URL(`/en/${query}`, main).href);

    const language = page.getByRole('navigation', { name: 'Language', exact: true });
    const currentEnglish = language.locator('[aria-current="true"]');
    const spanish = language.getByRole('link', { name: 'Español', exact: true });

    await expect(language.locator('svg')).toHaveCount(0);

    await expect(currentEnglish).toHaveAttribute('lang', 'en');

    await expect(currentEnglish).toContainText('English');

    await expect(currentEnglish.getByText('EN', { exact: true })).toBeVisible();

    await expect(spanish).toHaveText('ES');

    await expect(spanish).toHaveAttribute('hreflang', 'es');

    await expect(spanish).toHaveAttribute('lang', 'es');

    await expect(spanish).toHaveAttribute('href', `/es/${query}`);

    await expect(spanish).toHaveCSS('min-height', '44px');

    await expect(spanish).toHaveCSS('min-width', '44px');

    await page.getByRole('link', { name: 'Nive — Home', exact: true }).focus();

    await page.keyboard.press('Tab');

    await expect(spanish).toBeFocused();

    await page.keyboard.press('Enter');

    await expect(page).toHaveURL(new URL(`/es/${query}`, main).href);

    await expect(page.locator('html')).toHaveAttribute('lang', 'es');

    // Set the mobile viewport before navigation so Firefox does not resize a document in transition.
    const mobile = await page.context().newPage();

    await mobile.setViewportSize({ width: 320, height: 750 });

    await mobile.goto(page.url());

    const localized = mobile.getByRole('navigation', { name: 'Idioma', exact: true });
    const currentSpanish = localized.locator('[aria-current="true"]');
    const english = localized.getByRole('link', { name: 'English', exact: true });

    await expect(localized.locator('svg')).toHaveCount(0);

    await expect(currentSpanish).toHaveAttribute('lang', 'es');

    await expect(currentSpanish).toContainText('Español');

    await expect(currentSpanish.getByText('ES', { exact: true })).toBeVisible();

    await expect(english).toBeVisible();

    await expect(english).toHaveText('EN');

    await expect(english).toHaveAttribute('hreflang', 'en');

    await expect(english).toHaveAttribute('lang', 'en');

    await expect(english).toHaveAttribute('href', `/en/${query}`);

    await expect(english).toHaveCSS('min-height', '44px');

    await expect(english).toHaveCSS('min-width', '44px');

    const footer = mobile.getByRole('contentinfo');

    await expect(footer.getByRole('link', { name: 'Privacidad', exact: true })).toBeVisible();

    await expect(footer.getByRole('link', { name: 'Términos', exact: true })).toBeVisible();

    const scrollWidth = await mobile.evaluate(() => document.documentElement.scrollWidth);

    expect(scrollWidth).toBeLessThanOrEqual(320);

    await mobile.getByRole('link', { name: 'Nive — Inicio', exact: true }).focus();

    await mobile.keyboard.press('Tab');

    await expect(english).toBeFocused();

    await mobile.keyboard.press('Enter');

    await expect(mobile).toHaveURL(new URL(`/en/${query}`, main).href);

    await expect(mobile.locator('html')).toHaveAttribute('lang', 'en');

    await mobile.close();
  },
);

test(
  'gives the Angular auth language icon room while preserving localized links',
  { tag: '@devices' },
  async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 850 });

    await page.goto(surfacePath('auth', '/en/auth/sign-in/password'));

    const language = page.getByRole('navigation', { name: 'Language', exact: true });
    const icon = language.locator('svg');
    const spanish = language.getByRole('link', { name: 'Español', exact: true });

    await expect(icon).toHaveCSS('width', '20px');

    await expect(icon).toHaveCSS('margin-inline-end', '8px');

    await expect(spanish).toHaveCSS('min-height', '44px');

    await spanish.press('Enter');

    await expect(page).toHaveURL(
      (url) => url.hostname === 'auth.nive.localhost' && url.pathname === '/es/auth/sign-in/password',
    );

    const localized = page.getByRole('navigation', { name: 'Idioma', exact: true });
    const english = localized.getByRole('link', { name: 'English', exact: true });

    await expect(english).toBeVisible();

    await expect(localized.locator('svg')).toHaveCSS('width', '20px');

    await page.setViewportSize({ width: 320, height: 750 });

    await expect(localized.locator('svg')).toBeHidden();

    await expect(english).toBeVisible();
  },
);
