import type { Locator } from '@playwright/test';

import { expect, signup, test } from './support/fixtures';
import { setupPersonalVault } from './support/ledger';

test(
  'centers setup and unlock on desktop and keeps actions reachable in a short window',
  { tag: ['@shell', '@vault-unlock'] },
  async ({ page }) => {
    await signup(page);

    await page.setViewportSize({ width: 1366, height: 768 });

    const setupContent = page.locator('.setup-frame [data-slot="page-content"]');
    const expectCentered = async (content: Locator) => {
      await expect(content).toBeVisible();

      const layout = await content.evaluate((element) => {
        const main = element.closest('main')!;
        const area = main.getBoundingClientRect();
        const style = getComputedStyle(main);
        const bounds = element.getBoundingClientRect();

        return {
          above: bounds.top - area.top - parseFloat(style.paddingTop),
          below: area.bottom - bounds.bottom - parseFloat(style.paddingBottom),
          horizontal: (bounds.left + bounds.right - area.left - area.right) / 2,
        };
      });

      expect(layout.above).toBeGreaterThan(24);
      expect(Math.abs(layout.above - layout.below)).toBeLessThanOrEqual(1);
      expect(Math.abs(layout.horizontal)).toBeLessThanOrEqual(1);
    };
    const header = page.getByRole('banner');
    const signOut = header.getByRole('button', { name: 'Sign out', exact: true });

    await expect(signOut).toBeVisible();

    await expect(header.locator('app-language-switcher, [data-theme-switcher]')).toHaveCount(0);

    const setupLogo = await header.getByRole('img', { name: 'Nive' }).boundingBox();
    const signOutBox = await signOut.boundingBox();

    expect(setupLogo!.x).toBeLessThan(24);
    expect(signOutBox!.x).toBeGreaterThan(1200);

    await expectCentered(setupContent);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    await page.goto('/app/en/vault/unlock');

    const unlock = page.locator('app-vault-return-screen');
    const unlockContent = unlock.getByRole('region', { name: 'Welcome back' });
    const pin = unlockContent.getByLabel('Your PIN', { exact: true });

    await expect(pin).toBeVisible();

    const unlockLogo = await unlock.getByRole('img', { name: 'Nive' }).boundingBox();

    expect(unlockLogo!.x).toBeLessThan(24);

    await expectCentered(unlockContent);

    await page.setViewportSize({ width: 1366, height: 200 });

    await page.evaluate(() => window.scrollTo(0, 0));

    await expect(unlockContent.getByRole('heading')).toBeInViewport();

    const last = unlockContent.getByRole('link', { name: 'I forgot my PIN' });

    await last.scrollIntoViewIfNeeded();

    await expect(last).toBeInViewport({ ratio: 1 });
  },
);
