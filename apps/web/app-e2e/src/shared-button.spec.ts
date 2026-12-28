import { expect, test } from './support/fixtures';

for (const locale of ['en', 'es']) {
  test(`reuses the password visibility button after SSR in ${locale}`, { tag: '@shell' }, async ({ page, request }) => {
    const path = `/app/${locale}/auth/sign-in/password`;
    const response = await request.get(path);
    const html = await response.text();

    expect(response.ok()).toBe(true);
    expect(html).toMatch(/<button[^>]*aria-pressed="false"/);
    expect(html).not.toContain('ngskiphydration');

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await page.route('**/main-*.js', async (route) => {
      await gate;

      await route.continue();
    });

    const button = page.locator('button[aria-controls=account-password]');
    const password = page.locator('#account-password');
    let initial;

    try {
      await page.goto(path, { waitUntil: 'commit' });

      await expect(button).toBeVisible();

      const handle = await button.elementHandle();

      initial = handle;
    } finally {
      release();
    }

    await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

    await password.fill('synthetic passphrase');

    await button.click();

    await expect(password).toHaveAttribute('type', 'text');

    await expect(button).toHaveAttribute('aria-pressed', 'true');

    const reused = await button.evaluate((element, original) => element === original, initial);

    expect(reused).toBe(true);
  });
}

test('serves the native password button without JavaScript', { tag: '@shell' }, async ({ browser }, info) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: info.project.use.baseURL });

  try {
    const page = await context.newPage();

    await page.goto('/app/en/auth/sign-in/password');

    await expect(page.locator('button[aria-controls=account-password]')).toBeVisible();

    await expect(page.locator('button[type="submit"]')).toBeVisible();

    await expect(page.locator('button[app-theme-switcher]')).toBeDisabled();
  } finally {
    await context.close();
  }
});
