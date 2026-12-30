import { join } from 'node:path';

import type { Page, Route } from '@playwright/test';

import { expectStackedActions } from './support/action-layout';
import {
  authClientHeaders,
  expect,
  requestPairingWithPin,
  signup,
  test,
  waitForRequestWindow,
} from './support/fixtures';
import { openPersonal, openPersonalVaultDetails, setupPersonalVault } from './support/ledger';

const ownerPin = '048261';
const devicePin = '208146';
const policy = '**/api/vault/policy';

const cases = [
  {
    name: 'HTTP 429',
    locale: 'en',
    fail: (route: Route) =>
      route.fulfill({ status: 429, headers: { 'retry-after': '3' }, json: { error: 'rate_limited' } }),
    title: 'Link a device',
    message: 'We couldn’t open your vault. Try again later.',
    retry: 'Try again',
    unlock: 'Unlock your vault',
    pin: 'Your PIN',
    review: 'Review request',
    pairingCode: 'Pairing code',
    approve: 'Approve this device',
    deny: 'Deny request',
    approved: 'Device approved. The new device can finish linking.',
  },
  {
    name: 'no connection',
    locale: 'es',
    fail: (route: Route) => route.abort('internetdisconnected'),
    title: 'Vincular un dispositivo',
    message: 'No pudimos abrir tu bóveda. Intenta de nuevo más tarde.',
    retry: 'Intentar de nuevo',
    unlock: 'Desbloquea tu bóveda',
    pin: 'Tu PIN',
    review: 'Revisar solicitud',
    pairingCode: 'Código de vinculación',
    approve: 'Aprobar este dispositivo',
    deny: 'Rechazar solicitud',
    approved: 'Dispositivo aprobado. El dispositivo nuevo puede terminar de vincularse.',
  },
] as const;

async function captureError(page: Page, locale: string) {
  const directory = process.env['VIS644_SCREENSHOTS_DIR'];

  if (!(directory && test.info().project.name === 'auth-chromium')) {
    return;
  }

  await page.evaluate(() => document.fonts.ready);

  await page.screenshot({ path: join(directory, `link-device-retry-${locale}.png`), animations: 'disabled' });
}

for (const scenario of cases) {
  test(`retries the same device approval after ${scenario.name}`, { tag: '@pairing' }, async ({ page, browser }) => {
    test.slow();

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', ownerPin);

    await openPersonalVaultDetails(page);

    const workspace = page.url();
    const storageState = await page.context().storageState();
    const device = await browser.newContext({
      storageState,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const peer = await device.newPage();

      await peer.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      await peer.goto(workspace);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await peer.getByLabel('Your PIN', { exact: true }).fill(devicePin);

      await peer.getByLabel('Repeat your PIN', { exact: true }).fill(devicePin);

      await requestPairingWithPin(peer);

      const code = peer.getByRole('status', { name: /^Pairing code, / });

      await expect(code).toHaveText(/^\d{4} \d{4}$/);

      const link = peer.getByRole('link', { name: 'Review link for the other device', exact: true });
      const href = await link.getAttribute('href');
      const approval = new URL(href!, workspace);

      approval.pathname = approval.pathname.replace('/en/', `/${scenario.locale}/`);

      await waitForRequestWindow(25);

      await page.setViewportSize({ width: 390, height: 844 });

      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });

      await page.clock.install();

      const policyReads: string[] = [];

      await page.route(policy, (route) => {
        policyReads.push(route.request().method());

        return route.fallback();
      });

      await page.route(
        policy,
        (route) => {
          policyReads.push(route.request().method());

          return scenario.fail(route);
        },
        { times: 1 },
      );

      await page.goto(approval.href);

      const screen = page.locator('app-vault-pairing');
      const error = screen.getByRole('alert');
      const retry = screen.getByRole('button', { name: scenario.retry, exact: true });

      await expect(screen.getByRole('heading', { name: scenario.title, exact: true })).toBeVisible();

      await expect(error).toHaveText(scenario.message);

      await expectStackedActions(retry);

      await captureError(page, scenario.locale);

      await page.clock.fastForward(4_000);

      await expect(error).toBeVisible();

      expect(policyReads).toEqual(['GET']);

      await retry.click();

      const unlock = screen.getByRole('link', { name: scenario.unlock, exact: true });

      await expect(unlock).toBeVisible();

      await expect(error).toHaveCount(0);

      await expect(page).toHaveURL(approval.href);

      expect(policyReads).toEqual(['GET', 'GET']);

      await unlock.click();

      await page.getByLabel(scenario.pin, { exact: true }).fill(ownerPin);

      await expect(openPersonal(page)).toBeVisible();

      const review = page
        .getByRole('link', { name: scenario.review, exact: true })
        .and(page.locator(`[href="${approval.pathname}${approval.search}"]`));

      await expect(review).toBeVisible();

      await review.click();

      await expect(page).toHaveURL(approval.href);

      const approve = screen.getByRole('button', { name: scenario.approve, exact: true });
      const deny = screen.getByRole('button', { name: scenario.deny, exact: true });

      await expectStackedActions({ group: approve.locator('..'), buttons: [approve, deny] });

      const pairingCode = await code.innerText();

      await screen.getByLabel(scenario.pairingCode, { exact: true }).fill(pairingCode);

      await screen.getByLabel(scenario.pin, { exact: true }).fill(ownerPin);

      await approve.click();

      await expect(screen.getByRole('status').filter({ hasText: scenario.approved })).toBeVisible();
    } finally {
      await device.close();
    }
  });
}
