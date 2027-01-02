import type { Locator, Response } from '@playwright/test';

import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { addExpense, createHousehold, householdHome } from './support/household';
import { createLedgerAccount, setupPersonalVault } from './support/ledger';

const usageRoute = '**/domains/private-resources/space-usage';

async function expectDisabledUsage(response: Response) {
  expect(response.ok()).toBe(true);

  const request = response.request();
  const body = request.postData();
  const reply = await response.text();

  expect(request.method()).toBe('POST');
  expect(request.headers()).toHaveProperty('x-csrf-token');
  expect(Buffer.byteLength(body ?? '')).toBeLessThan(1024);
  expect(JSON.parse(reply)).toEqual({ enabled: false });
  expect(Buffer.byteLength(reply)).toBe(17);
}

async function expectQuietNotice(notice: Locator) {
  await expect(notice.getByRole('status')).toBeEmpty();

  await expect(notice.getByRole('button')).toHaveCount(0);

  await expect(notice.locator(':scope > div')).toHaveCSS('display', 'contents');
}

test(
  'vault homes keep disabled space checks quiet and limit reads after saves',
  { tag: '@vault-space' },
  async ({ page }) => {
    test.setTimeout(180_000);

    const reads = new Map<string, number>();
    const notice = page.locator('app-vault-space-notice');

    page.on('request', (request) => {
      if (request.url().endsWith('/space-usage')) {
        reads.set(request.url(), (reads.get(request.url()) ?? 0) + 1);
      }
    });

    await signup(page);

    const personalUsage = page.waitForResponse(usageRoute);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    const personal = await personalUsage;

    await expectDisabledUsage(personal);

    await expectQuietNotice(notice);

    await createLedgerAccount(page, 'Test cash');

    expect(reads.get(personal.url())).toBe(1);

    await waitForRequestWindow(30);

    await householdHome(page);

    const householdUsage = page.waitForResponse(usageRoute);

    await createHousehold(page);

    const household = await householdUsage;

    await expectDisabledUsage(household);

    await expectQuietNotice(notice);

    expect(household.url()).not.toBe(personal.url());

    await addExpense(page, 'First expense');

    expect(reads.get(household.url())).toBe(1);

    await waitForRequestWindow(20);

    // Move only the browser clock. Three minutes remains inside the signed-operation clock tolerance.
    const afterInterval = new Date(Date.now() + 181_000);

    await page.clock.setFixedTime(afterInterval);

    expect(reads.get(household.url())).toBe(1);

    const nextUsage = page.waitForResponse(household.url());

    await addExpense(page, 'Second expense');

    const next = await nextUsage;

    await expectDisabledUsage(next);

    await expectQuietNotice(notice);

    expect(reads.get(personal.url())).toBe(1);
    expect(reads.get(household.url())).toBe(2);
  },
);
