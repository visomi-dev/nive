import { expect, test } from './support/fixtures';

for (const width of [360, 1023, 1024, 1440]) {
  test(`keeps sign-in keyboard navigation visible at ${width}px`, { tag: ['@shell', '@i18n'] }, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });

    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });

    const response = await page.goto('/app/es/auth/sign-in/password');

    expect(response?.ok()).toBe(true);

    await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

    await expect(page.locator('#password-email')).toBeEnabled();

    await page.locator('#password-email').focus();

    await page.keyboard.press('Tab');

    await expect(page.locator('#account-password')).toBeFocused();

    await expect(page.locator('#account-password')).toBeInViewport();

    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

    expect(fits).toBe(true);

    const links = page.locator('section footer a');

    const targets = await links.all();

    for (const link of targets) {
      const bounds = await link.boundingBox();

      expect(bounds?.width).toBeGreaterThanOrEqual(44);
      expect(bounds?.height).toBeGreaterThanOrEqual(44);
    }
  });
}
