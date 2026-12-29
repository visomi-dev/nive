import type { Page, TestInfo } from '@playwright/test';

import { expect, signup, test, surfacePath } from './support/fixtures';
import { setupPersonalVault } from './support/ledger';
import { pin, resumeLegacyWelcome } from './support/welcome';

import { browserPrivacyCopy } from '@visomi-stack/web-shared-observability';

async function capture(page: Page, info: TestInfo, filename: string) {
  if (!(info.project.name === 'auth-chromium')) {
    return;
  }

  await page.evaluate(() => document.fonts.ready);

  await page.screenshot({ path: info.outputPath(filename), animations: 'disabled' });
}

test(
  'keeps the desktop frame and grouped settings keyboard accessible',
  { tag: ['@devices', '@shell'] },
  async ({ page, baseURL }, info) => {
    await page.setViewportSize({ width: 1680, height: 900 });

    const email = await signup(page);

    await resumeLegacyWelcome(page);

    await page.getByRole('button', { name: 'Continue', exact: true }).press('Enter');

    await expect(page.getByRole('heading', { name: 'How often do you get paid?' })).toBeFocused();

    await page.goto('/app/en/menu');

    const sidebar = page.locator('app-sidebar');
    const navigation = sidebar.getByRole('navigation', { name: 'Primary navigation' });
    const menuLink = navigation.getByRole('link', { name: 'Menu', exact: true });
    const main = page.getByRole('main');
    const panel = page.locator('[data-slot="shell-panel"]');
    const brand = page.getByRole('link', { name: 'Nive', exact: true });

    await expect(brand).toHaveCount(1);

    await expect(brand).toHaveAttribute('href', '/app/en/home');

    await expect(navigation.getByRole('link')).toHaveText(['Home', 'Personal', 'Household', 'Menu']);

    await brand.press('Enter');

    await expect(page).toHaveURL('/app/en/welcome');

    await expect(main.getByRole('heading', { name: 'How often do you get paid?' })).toBeFocused();

    await page.goto('/app/en/menu/security');

    await main.getByRole('link', { name: 'Vaults', exact: true }).press('Enter');

    await expect(page).toHaveURL('/app/en/vault');

    await expect(main.getByRole('button', { name: 'Set up my vault' })).toBeVisible();

    await expect(menuLink).toHaveAttribute('aria-current', 'page');

    await menuLink.press('Enter');

    await expect(page).toHaveURL('/app/en/menu');

    await expect(main.getByRole('heading', { level: 1, name: 'Menu', exact: true })).toBeFocused();

    await expect(main).toHaveJSProperty('scrollTop', 0);

    await expect(panel).toHaveCSS('border-radius', '0px');

    await expect(panel).toHaveCSS('border-top-width', '0px');

    await expect(panel).toHaveCSS('box-shadow', 'none');

    const before = await sidebar.boundingBox();

    await main.evaluate((element) => {
      const fixture = document.createElement('div');

      fixture.style.minHeight = '2000px';
      element.append(fixture);
      element.scrollTop = 350;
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
          };
        }),
      )
      .toEqual({ meetsRail: true, meetsViewport: true, centeredContent: true });

    await expect.poll(() => main.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

    const after = await sidebar.boundingBox();

    expect(after).toEqual(before);

    const documentScroll = await page.evaluate(() => document.scrollingElement!.scrollTop);

    expect(documentScroll).toBe(0);

    await capture(page, info, 'shell-desktop-expanded-en.png');

    await sidebar.getByRole('button', { name: 'Collapse sidebar' }).press('Enter');

    const expand = sidebar.getByRole('button', { name: 'Expand sidebar' });

    await expect(expand).toBeFocused();

    await expect(expand).toHaveAttribute('aria-expanded', 'false');

    await expect(sidebar).toHaveCSS('width', '72px');

    await expect(brand).toHaveCount(1);

    await expect(menuLink).toHaveAttribute('title', 'Menu');

    await expect(menuLink.locator('[data-slot="label"]')).toHaveCSS('position', 'absolute');

    await expect(menuLink.locator('svg')).toBeVisible();

    await capture(page, info, 'shell-desktop-compact-en.png');

    await expand.press('Enter');

    await expect(sidebar).toHaveCSS('width', '272px');

    await main.getByRole('link', { name: 'Help and privacy' }).press('Enter');

    await expect(main.getByRole('heading', { name: 'Help and privacy' })).toBeFocused();

    const policyUrl = new URL('/en/privacy/', baseURL);

    policyUrl.hostname = 'www.nive.localhost';

    const privacy = page.getByRole('link', { name: browserPrivacyCopy.en.privacy, exact: true });

    await expect(privacy).toHaveCount(1);

    await expect(privacy).toHaveAttribute('href', policyUrl.href);

    await main.getByRole('link', { name: 'Help', exact: true }).focus();

    await page.keyboard.press('Tab');

    await expect(privacy).toBeFocused();

    const back = main.getByRole('link', { name: 'Back to menu', exact: true });

    await expect(back).toHaveText('Menu');

    await expect(back.locator('svg')).toHaveAttribute('aria-hidden', 'true');

    await back.press('Enter');

    await main.getByRole('link', { name: 'Your account' }).press('Enter');

    await expect(main.getByRole('heading', { name: 'Your account' })).toBeFocused();

    await expect(main.getByText(email, { exact: true })).toBeVisible();

    await expect(menuLink).toHaveAttribute('aria-current', 'page');

    for (const [name, path] of [
      ['Email', '/account'],
      ['Password', '/security/password'],
      ['Google', '/security/google'],
      ['Two-step verification', '/security/totp'],
    ]) {
      await expect(main.getByRole('link', { name, exact: true })).toHaveAttribute('href', `/app/en${path}`);
    }

    await expect(main.getByRole('link', { name: 'Passkey', exact: true })).toHaveAttribute(
      'href',
      '/app/en/vault/passkeys',
    );

    const sessions = main.getByRole('link', { name: 'Sessions', exact: true });

    await expect(sessions).toHaveAttribute('href', '/app/en/security/sessions');

    await sessions.press('Enter');

    await expect(page).toHaveURL(surfacePath('app', '/app/en/security/sessions'));

    await expect(page.getByRole('link', { name: 'Security', exact: true })).toHaveAttribute('aria-current', 'page');

    await expect(page.getByRole('link', { name: 'Security', exact: true })).toHaveClass(/font-semibold/);

    const accountHeader = page.getByRole('banner');
    const accountTheme = accountHeader.locator('[data-theme-switcher]');
    const backToMenu = main.getByRole('link', { name: 'Back to menu', exact: true });
    const accountLanguage = accountHeader.getByRole('navigation', { name: 'Language', exact: true });

    await expect(accountTheme).toBeEnabled();

    await expect(accountLanguage).toBeVisible();

    const [backBox, languageBox, themeBox, titleBox] = await Promise.all(
      [backToMenu, accountLanguage, accountTheme, main.getByRole('heading', { level: 1 })].map((locator) =>
        locator.boundingBox(),
      ),
    );

    expect(backBox!.x).toBeCloseTo(titleBox!.x);
    expect(backBox!.y).toBeGreaterThan(languageBox!.y + languageBox!.height);
    expect(titleBox!.y).toBeGreaterThan(backBox!.y + backBox!.height);
    expect(languageBox!.x + languageBox!.width).toBeLessThan(themeBox!.x);
    expect(titleBox!.y).toBeLessThan(190);
    expect(themeBox!.x + themeBox!.width - titleBox!.x).toBeGreaterThan(800);

    await page.setViewportSize({ width: 390, height: 844 });

    const mobileHeader = page.getByRole('banner');

    await expect(backToMenu).toHaveAttribute('href', '/app/en/menu');

    await expect(mobileHeader.getByRole('link')).toHaveCount(1);

    await expect(mobileHeader.locator('[data-theme-switcher]')).toBeEnabled();

    await page.getByRole('link', { name: 'Español', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('app', '/app/es/security/sessions'));

    await expect(page.getByRole('link', { name: 'Seguridad', exact: true })).toHaveAttribute('aria-current', 'page');

    await page.setViewportSize({ width: 1680, height: 900 });

    await page.getByRole('link', { name: 'Abre Nive', exact: true }).click();

    // WebKit can finish the click on a history update while the vault document is still pending.
    await expect(page).toHaveURL(surfacePath('vault', '/app/es/welcome'), { timeout: 15_000 });

    await expect(page.getByRole('navigation', { name: 'Navegación principal', exact: true })).toHaveCount(0);

    await expect(main.getByRole('heading', { name: '¿Cada cuándo recibes tu dinero?', exact: true })).toBeFocused();

    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto('/app/es/menu/help');

    const mobileBack = main.getByRole('link', { name: 'Volver al menú', exact: true });

    await expect(mobileBack).toHaveText('Menú');

    await expect(page.getByRole('button', { name: 'Contraer menú lateral' })).toHaveCount(0);

    await expect(page.getByRole('link', { name: 'Nive', exact: true })).toHaveCount(0);

    const mobilePrivacy = main.getByRole('link', { name: browserPrivacyCopy.es.privacy, exact: true });

    await expect(mobilePrivacy).toHaveAttribute('href', new URL('/es/privacy/', policyUrl).href);

    await main.getByRole('link', { name: 'Ayuda', exact: true }).focus();

    await page.keyboard.press('Tab');

    await expect(mobilePrivacy).toBeFocused();

    await mobileBack.press('Enter');

    await main.getByRole('link', { name: 'Tu cuenta', exact: true }).press('Enter');

    await expect(main.getByRole('link', { name: 'Verificación en dos pasos', exact: true })).toHaveAttribute(
      'href',
      '/app/es/security/totp',
    );

    await main.getByRole('link', { name: 'Sesiones', exact: true }).press('Enter');

    await expect(page).toHaveURL(surfacePath('app', '/app/es/security/sessions'));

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

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    await page.locator('app-sidebar').getByRole('link', { name: 'Home', exact: true }).click();

    const desktopSetup = main.getByRole('link', { name: 'Continue setup', exact: true });

    await expect(desktopSetup).toHaveCount(1);

    await expect(desktopSetup).toHaveClass(/\bhome-setup-primary\b/);

    await expect(desktopSetup).toHaveCSS('background-color', 'rgb(214, 245, 160)');

    await expect(main.locator('.home-field app-welcome-art[aria-hidden="true"]')).toBeVisible();

    await expect(main.getByRole('heading', { level: 1 })).toHaveText('Home');

    await expect(main.getByRole('link', { name: 'Set up spending' })).toHaveCount(0);

    await capture(page, info, 'home-desktop-en.png');

    await page.setViewportSize({ width: 320, height: 750 });

    await page.emulateMedia({ colorScheme: 'dark' });

    await page.goto('/app/en/menu/preferences');

    await page.getByRole('link', { name: 'Español', exact: true }).click();

    await expect(page).toHaveURL('/app/es/menu/preferences');

    await page
      .getByRole('navigation', { name: 'Navegación principal' })
      .getByRole('link', { name: 'Inicio', exact: true })
      .click();

    await expect(page).toHaveURL(/\/es\/home$/);

    const locked = main.getByRole('region', { name: 'Hola de nuevo', exact: true });

    await locked.getByLabel('Tu PIN', { exact: true }).fill(pin);

    await expect(main.getByRole('heading', { level: 1 })).toHaveText('Inicio');

    const mobileSetup = main.getByRole('link', { name: 'Continuar configuración', exact: true });

    await expect(mobileSetup).toHaveCount(1);

    await expect(mobileSetup).toHaveClass(/\bhome-setup-below\b/);

    const personal = page
      .getByRole('navigation', { name: 'Navegación principal' })
      .getByRole('link', { name: 'Personal', exact: true });

    await expect(personal).toHaveAttribute('href', '/app/es/personal');

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);

    expect(scrollWidth).toBeLessThanOrEqual(320);

    await capture(page, info, 'home-mobile-es.png');

    await personal.press('Enter');

    await expect(page).toHaveURL(/\/es\/personal$/);

    await expect(main.getByRole('heading', { level: 1, name: 'Personal', exact: true })).toBeFocused();
  },
);

test(
  'focuses Personal finances after its navigation link is activated before hydration',
  { tag: '@devices' },
  async ({ page }) => {
    await signup(page);

    await page.goto('/app/en/personal');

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

      await page.goto('/app/es/vault', { waitUntil: 'commit' });

      const main = page.getByRole('main');

      await expect(page.locator('header [data-theme-switcher]')).toHaveCount(0);

      await page
        .getByRole('navigation', { name: 'Navegación principal', exact: true })
        .getByRole('link', { name: 'Personal', exact: true })
        .press('Enter');

      await expect(page).toHaveURL('/app/es/personal');

      // Both theme logos are exposed until the new document applies its styles.
      await expect(main.getByRole('img', { name: 'Nive', exact: true })).toHaveCount(1);

      await expect(main.getByRole('heading', { level: 1, name: 'Personal', exact: true })).toHaveCount(0);

      release();

      await expect(main.getByRole('heading', { level: 1, name: 'Hola de nuevo', exact: true })).toBeFocused();

      await main.getByLabel('Tu PIN', { exact: true }).fill(pin);

      await expect(main.getByRole('heading', { level: 1, name: 'Personal', exact: true })).toBeFocused();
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

    await page.getByRole('banner').getByRole('link', { name: 'Nive', exact: true }).focus();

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

    await mobile.getByRole('banner').getByRole('link', { name: 'Nive', exact: true }).focus();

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

    await page.goto(surfacePath('auth', '/app/en/auth/sign-in/password'));

    const language = page.getByRole('banner').getByRole('navigation', { name: 'Language', exact: true });
    const icon = language.locator('svg');
    const spanish = language.getByRole('link', { name: 'Español', exact: true });

    await expect(icon).toHaveCSS('width', '20px');

    await expect(icon).toHaveCSS('margin-inline-end', '8px');

    await expect(spanish).toHaveCSS('min-height', '44px');

    await spanish.press('Enter');

    await expect(page).toHaveURL(
      (url) => url.hostname === 'www.nive.localhost' && url.pathname === '/app/es/auth/sign-in/password',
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
