import type { Page } from '@playwright/test';

import { requests } from './support/consent-network';
import { expect, openAccount, register, test } from './support/fixtures';

import { browserConsentKey, browserPrivacyCopy, isBrowserActivity } from '@visomi-stack/web-shared-observability';

function isProductActivity(payload: unknown): boolean {
  return isBrowserActivity(payload) && (payload.kind === 'product_flow' || payload.kind === 'product_usage');
}

const activityResponse = (page: Page) =>
  page.waitForResponse((response) => {
    const request = response.request();

    return (
      new URL(response.url()).pathname === '/telemetry/activity' &&
      request.method() === 'POST' &&
      isProductActivity(request.postDataJSON())
    );
  });

const area = { tag: ['@consent', '@telemetry'] };

test(
  'uses the banner grant for Nive flow and usage requests and discards revoked activity',
  area,
  async ({ page, context }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.emulateMedia({ colorScheme: 'light' });

    const observed = requests(page);
    const productActivity = () =>
      observed.filter(({ path, payload }) => path === '/telemetry/activity' && isProductActivity(payload));
    const advance = page.getByRole('button', { name: 'Continue', exact: true });

    const syntheticEmail = await register(page);

    await advance.click();

    await expect(page.getByRole('heading', { name: 'How do you want to start?' })).toBeVisible();

    expect(observed).toEqual([]);

    const settings = await context.newPage();

    await settings.setViewportSize({ width: 1280, height: 900 });

    await settings.goto(page.url());

    const account = await openAccount(settings);

    await account.getByText('Settings', { exact: true }).click();

    await account.getByRole('link', { name: 'Privacy', exact: true }).click();

    const toggle = settings.getByRole('switch', { name: 'Share browser diagnostics and usage' });

    await expect(settings).toHaveURL('/app/en/settings/privacy');

    await expect(toggle).toBeEnabled();

    await expect(toggle).not.toBeChecked();

    await page
      .getByRole('region', { name: browserPrivacyCopy.en.title })
      .getByRole('button', { name: browserPrivacyCopy.en.accept, exact: true })
      .click();

    await expect(toggle).toBeChecked();

    await advance.click();

    await expect(page.getByRole('heading', { name: 'What’s your budget?' })).toBeVisible();

    // The method step was already in progress when the grant was given.
    expect(productActivity()).toEqual([]);

    const response = activityResponse(page);

    await page.getByRole('button', { name: 'Back', exact: true }).click();

    const cancellation = await response;

    expect(cancellation.status()).toBe(202);
    expect(cancellation.request().postDataJSON()).toEqual({
      kind: 'product_flow',
      flow: 'onboarding',
      phase: 'shape',
      outcome: 'cancelled',
      durationMs: expect.any(Number),
    });
    const headers = await cancellation.request().allHeaders();

    expect(headers).not.toHaveProperty('cookie');
    expect(headers).not.toHaveProperty('referer');

    await settings.screenshot({ path: info.outputPath('privacy-settings.png'), animations: 'disabled' });

    await toggle.click();

    await expect(toggle).not.toBeChecked();

    await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), browserConsentKey)).toBe('reject');

    const revokedAt = observed.length;

    await advance.click();

    await expect(page.getByRole('heading', { name: 'What’s your budget?' })).toBeVisible();

    expect(observed.slice(revokedAt)).toEqual([]);

    await toggle.press('Space');

    await expect(toggle).toBeChecked();

    await page.getByRole('button', { name: 'Back', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'How do you want to start?' })).toBeVisible();

    // A fresh grant cannot release either in-progress operation.
    expect(productActivity()).toHaveLength(1);

    const usageRequest = activityResponse(page);

    await page.reload();

    const usage = await usageRequest;

    expect(usage.status()).toBe(202);
    expect(usage.request().postDataJSON()).toEqual({ kind: 'product_usage', feature: 'onboarding', event: 'opened' });
    expect(JSON.stringify(observed)).not.toContain(syntheticEmail);
  },
);
