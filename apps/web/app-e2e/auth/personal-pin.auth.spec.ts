import { createLedgerAccount, lockPersonalVault, personalTopic, setupPersonalVault } from './support/ledger';
import { expect, signup, test } from './support/fixtures';

test(
  'sets up the shared vault with a PIN without passkeys and reopens the saved ledger',
  { tag: '@personal' },
  async ({ page }) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.goto('/app/en/personal');

    const accounts = page.locator('app-personal-accounts').getByRole('region', { name: 'Accounts', exact: true });
    const locked = page.getByRole('region', { name: 'Welcome back', exact: true });
    const pin = locked.getByLabel('Your PIN', { exact: true });
    const accountName = 'Synthetic PIN account';
    const account = accounts.getByRole('listitem').filter({ hasText: accountName });

    await setupPersonalVault(page, 'pin');

    await createLedgerAccount(page, accountName);

    await expect(account).toBeVisible();

    await lockPersonalVault(page);

    await expect(locked.getByRole('heading')).toBeFocused();

    await expect(account).toHaveCount(0);

    await page.goto('/app/en/personal/movements#personal-movements');

    await page.reload();

    await expect(pin).toBeVisible();

    await expect(locked.getByLabel('Repeat your PIN', { exact: true })).toHaveCount(0);

    await pin.fill('999999');

    await expect(pin).toBeFocused();

    await expect(pin).toHaveAttribute('aria-invalid', 'true');

    await expect(pin).toHaveAccessibleDescription(
      '6 digits This PIN didn’t unlock your vault. Check it and try again.',
    );

    await expect(locked.getByRole('link')).toHaveText('I forgot my PIN');

    await pin.fill('048261');

    const history = page.getByRole('heading', { name: 'Movements', exact: true });

    await expect(history).toBeFocused();

    await expect(history).toBeInViewport();

    await expect(page).toHaveURL('/app/en/personal/movements#personal-movements');

    await personalTopic(page, 'accounts');

    await expect(account).toBeVisible();

    await expect(locked).toHaveCount(0);

    await test.step('Fit each topic at 320, 390 and 1280 pixels with doubled text', async () => {
      for (const topic of ['movements', 'accounts', 'budget', 'goals', 'debts', 'shopping']) {
        await personalTopic(page, topic);

        const main = page.getByRole('main');

        await expect(main.getByRole('heading', { level: 1 })).toHaveCount(1);

        for (const width of [320, 390, 1280]) {
          await page.setViewportSize({ width, height: 844 });

          for (const fontSize of ['100%', '200%']) {
            await page.evaluate((size) => document.documentElement.style.setProperty('font-size', size), fontSize);

            const layout = await main.evaluate((element) => ({
              width: element.clientWidth,
              contentWidth: element.scrollWidth,
              backTarget: element.querySelector('a')?.getBoundingClientRect().height ?? 0,
            }));

            expect(layout.contentWidth).toBeLessThanOrEqual(layout.width + 1);
            expect(layout.backTarget).toBeGreaterThanOrEqual(44);
          }
        }

        await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));
      }
    });
  },
);
