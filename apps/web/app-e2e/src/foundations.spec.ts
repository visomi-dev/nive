import { expect, test } from './support/fixtures';

function route(locale = 'en') {
  return `/app/${locale}/foundations`;
}

for (const locale of ['en', 'es']) {
  const destination = locale === 'en' ? 'es' : 'en';

  test(
    `keeps the current ${locale} language and the Foundations fragment when switching`,
    { tag: '@shell' },
    async ({ page }) => {
      await page.goto(`${route(locale)}?view=buttons#button-heading`);

      const current = page.locator('app-language-switcher [data-current-language]');
      const alternate = page.locator('app-language-switcher [data-language-switcher]');

      await expect(current).toHaveText(locale === 'en' ? 'English' : 'Español');

      await expect(current).toHaveAttribute('aria-current', 'true');

      await expect(alternate).toHaveAttribute('href', `/app/${destination}/foundations?view=buttons#button-heading`);

      await alternate.click();

      await expect(page).toHaveURL(`/app/${destination}/foundations?view=buttons#button-heading`);

      await expect(page.locator('#button-heading')).toBeVisible();
    },
  );

  test(
    `renders ${locale} on the server, loads assets and hydrates without errors`,
    { tag: '@shell' },
    async ({ page, request }, info) => {
      const path = route(locale);
      const response = await request.get(path);
      const markup = await response.text();

      expect(response.status()).toBe(200);
      expect(markup).toContain(`<html lang="${locale === 'en' ? 'en-US' : locale}"`);
      expect(markup).toContain(locale === 'en' ? 'Type, color, and layout' : 'Tipografía, color y diseño');
      expect(markup).toContain('ngh="');
      const errors: string[] = [];

      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') {
          errors.push(message.text());
        }
      });

      await page.goto(path);

      await expect(page.getByRole('heading', { level: 1 })).toHaveText(
        locale === 'en' ? 'Type, color, and layout' : 'Tipografía, color y diseño',
      );

      await page.evaluate(() => document.fonts.ready);

      await expect(page.locator('body')).toHaveCSS('font-family', /Manrope/);

      await expect(page.getByRole('heading', { level: 1 })).toHaveCSS('font-family', /Manrope/);

      await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

      await page.reload();

      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      expect(errors).toEqual([]);

      await page.screenshot({
        path: info.outputPath(`foundations-${locale}-desktop.png`),
        fullPage: true,
        animations: 'disabled',
      });
    },
  );
}

test(
  'remembers explicit themes and follows system changes only in system mode',
  { tag: '@shell' },
  async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });

    await page.addInitScript(() => {
      if (!localStorage.getItem('nive.theme')) {
        localStorage.setItem('nive.theme', 'dark');
      }
    });

    await page.goto(route());

    const control = page.locator('[data-theme-select]');

    await expect(page.locator('app-root')).toHaveClass(/dark/);

    await expect(control).toHaveValue('dark');

    await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');

    await control.selectOption('light');

    await expect(page.locator('app-root')).not.toHaveClass(/dark/);

    await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');

    await page.emulateMedia({ colorScheme: 'dark' });

    await expect(page.locator('app-root')).not.toHaveClass(/dark/);

    await control.selectOption('system');

    await expect(page.locator('app-root')).toHaveClass(/dark/);

    await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');

    await page.emulateMedia({ colorScheme: 'light' });

    await expect(page.locator('app-root')).not.toHaveClass(/dark/);

    await control.selectOption('dark');

    const stored = await page.evaluate(() => localStorage.getItem('nive.theme'));

    expect(stored).toBe('dark');

    await page.reload();

    await expect(control).toHaveValue('dark');
  },
);

test('keeps theme controls usable when storage is blocked', { tag: '@shell' }, async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new Error('synthetic_storage_blocked');
      },
    });
  });

  await page.emulateMedia({ colorScheme: 'dark' });

  await page.goto(route());

  await expect(page.locator('app-root')).toHaveClass(/dark/);

  await page.locator('[data-theme-select]').selectOption('light');

  await expect(page.locator('app-root')).not.toHaveClass(/dark/);
});

test('supports keyboard focus, reduced motion and a narrow viewport', { tag: '@shell' }, async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });

  await page.goto(route('es'));

  await page.keyboard.press('Tab');

  await expect(page.getByRole('link', { name: 'Saltar al contenido' })).toBeFocused();

  await expect(page.locator('html')).toHaveCSS('scroll-behavior', 'auto');

  const overflowing = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

  expect(overflowing).toBe(false);

  await page.locator('[data-theme-select]').focus();

  await expect(page.locator('[data-theme-select]')).toHaveCSS('outline-style', 'solid');

  await page.evaluate(() => document.fonts.ready);

  await page.screenshot({
    path: info.outputPath('foundations-es-mobile-dark.png'),
    fullPage: true,
    animations: 'disabled',
  });
});

test('serves readable content with JavaScript disabled', { tag: '@shell' }, async ({ browser }, info) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: info.project.use.baseURL });

  try {
    const page = await context.newPage();

    await page.goto(route('es'));

    await expect(page.getByRole('heading', { name: 'Tipografía, color y diseño' })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('uses the system preference when the stored theme is invalid', { tag: '@shell' }, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('nive.theme', 'invalid'));

  await page.emulateMedia({ colorScheme: 'dark' });

  await page.goto(route());

  await expect(page.locator('app-root')).toHaveClass(/dark/);

  await expect(page.locator('[data-theme-select]')).toHaveValue('system');
});
