import { expect, test } from './support/fixtures';

function route(locale = 'en') {
  return `/app/${locale}/auth/sign-in/password`;
}

for (const locale of ['en', 'es']) {
  const destination = locale === 'en' ? 'es' : 'en';

  test(
    `keeps the current ${locale} language and the safe return path when switching`,
    { tag: '@shell' },
    async ({ page }) => {
      await page.goto(`${route(locale)}?returnTo=%2Faccount#account-password`);

      const current = page.locator('app-language-switcher [data-current-language]');
      const alternate = page.locator('app-language-switcher [data-language-switcher]');

      await expect(current).toHaveText(locale === 'en' ? 'English' : 'Español');

      await expect(current).toHaveAttribute('aria-current', 'true');

      await expect(alternate).toHaveAttribute('href', `/app/${destination}/auth/sign-in/password?returnTo=%2Faccount`);

      await alternate.click();

      await expect(page).toHaveURL(`/app/${destination}/auth/sign-in/password?returnTo=%2Faccount`);

      await expect(page.locator('#account-password')).toBeVisible();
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

    const control = page.locator('button[app-theme-switcher]');

    await expect(page.locator('app-root')).toHaveClass(/dark/);

    await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');

    await control.click();

    await expect(page.locator('app-root')).not.toHaveClass(/dark/);

    await page.emulateMedia({ colorScheme: 'dark' });

    await expect(page.locator('app-root')).not.toHaveClass(/dark/);

    await control.click();

    const stored = await page.evaluate(() => localStorage.getItem('nive.theme'));

    expect(stored).toBe('dark');

    await page.reload();

    await expect(page.locator('app-root')).toHaveClass(/dark/);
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

  await page.locator('button[app-theme-switcher]').click();

  await expect(page.locator('app-root')).not.toHaveClass(/dark/);
});

test('serves readable content with JavaScript disabled', { tag: '@shell' }, async ({ browser }, info) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: info.project.use.baseURL });

  try {
    const page = await context.newPage();

    await page.goto(route('es'));

    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('uses the system preference when the stored theme is invalid', { tag: '@shell' }, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('nive.theme', 'invalid'));

  await page.emulateMedia({ colorScheme: 'dark' });

  await page.goto(route());

  await expect(page.locator('app-root')).toHaveClass(/dark/);

  await page.emulateMedia({ colorScheme: 'light' });

  await expect(page.locator('app-root')).not.toHaveClass(/dark/);
});
