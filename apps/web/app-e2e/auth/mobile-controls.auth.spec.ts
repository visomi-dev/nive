import type { Locator } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expectActionAligned } from './support/action-layout';
import {
  authClientHeaders,
  continueAfterSignup,
  expect,
  expectLockedHome,
  passwordStart,
  setAccountRole,
  signup,
  surfacePath,
  test,
  verifyPasswordSignup,
} from './support/fixtures';
import { setupPersonalVault } from './support/ledger';

async function expectCenteredAction(action: Locator): Promise<void> {
  await expect(action).toBeVisible();

  await expect(action).toBeEnabled();

  await action.page().evaluate(() => document.fonts.ready);

  const geometry = await action.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let label = walker.nextNode();

    while (label && !label.textContent?.trim()) {
      label = walker.nextNode();
    }

    if (!label) {
      throw new Error('The action has no text label');
    }

    const range = document.createRange();

    const content = label.textContent ?? '';
    const textStart = content.indexOf(content.trimStart());

    range.setStart(label, textStart);
    range.setEnd(label, content.trimEnd().length);
    const measure = () => {
      const bounds = element.getBoundingClientRect();
      const text = range.getBoundingClientRect();

      return {
        width: bounds.width,
        height: bounds.height,
        lines: range.getClientRects().length,
        centered: Math.abs(bounds.left + bounds.width / 2 - (text.left + text.width / 2)),
        textRight: text.right,
      };
    };

    const before = measure();

    if (!(element instanceof HTMLButtonElement)) {
      return { before };
    }

    const original = element.getAttribute('aria-busy');

    element.setAttribute('aria-busy', 'true');
    const during = measure();
    const spinner = getComputedStyle(element, '::after');
    const spinnerStart =
      element.getBoundingClientRect().right -
      parseFloat(getComputedStyle(element).borderInlineEndWidth) -
      parseFloat(spinner.insetInlineEnd) -
      parseFloat(spinner.width);

    if (original === null) {
      element.removeAttribute('aria-busy');
    } else {
      element.setAttribute('aria-busy', original);
    }

    return { before, during, spinnerStart };
  });

  expect(geometry.before.lines).toBe(1);
  expect(geometry.before.centered).toBeLessThanOrEqual(1);

  if (!geometry.during) {
    return;
  }

  expect(geometry.during).toEqual(geometry.before);
  expect(geometry.spinnerStart).toBeGreaterThanOrEqual(geometry.during.textRight);
}

test(
  'keeps the long Spanish passkey labels centered on one line at 360px',
  {
    tag: ['@sign-up', '@recovery'],
  },
  async ({ page, browser, baseURL }) => {
    await page.setViewportSize({ width: 360, height: 740 });

    await page.goto(surfacePath('vault', '/es/passkey/sign-up'));

    await expectCenteredAction(page.getByRole('button', { name: 'Crear mi llave de acceso', exact: true }));

    const email = await signup(page);

    await page.goto(surfacePath('vault', '/en/personal'));

    await setupPersonalVault(page, 'pin');

    const directory = await page.request.get('/api/vault/workspaces');
    const { items } = await directory.json();
    const { tenantId, scopeId } = items.find(({ kind }: { kind: string }) => kind === 'personal');
    const query = new URLSearchParams({ tenantId, scopeId, objectId: scopeId, sample: 'vault-backup' });
    const fresh = await browser.newContext({
      baseURL,
      viewport: { width: 360, height: 740 },
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      // Exercise the layout of the passkey option even on browsers without a PRF authenticator.
      await fresh.addInitScript(() => {
        const unavailable = Promise.reject.bind(
          Promise,
          new DOMException('No authenticator in the layout test', 'NotSupportedError'),
        );

        Object.defineProperty(navigator, 'credentials', { value: { create: unavailable, get: unavailable } });
        Object.defineProperty(window, 'PublicKeyCredential', {
          value: { getClientCapabilities: () => Promise.resolve({ 'extension:prf': true }) },
        });
      });

      const recovery = await fresh.newPage();

      await passwordStart(recovery, email);

      const verification = await readMailCode(email);

      await recovery.getByLabel('Verification code', { exact: true }).fill(verification);

      await expectLockedHome(recovery);

      const recoveryUrl = surfacePath('vault', `/es/vault/pairing?${query}`);
      const openRecovery = async () => {
        await recovery.goto(recoveryUrl);

        await recovery.getByRole('button', { name: 'Recupera tu bóveda', exact: true }).click();

        await expect(recovery.getByLabel('Tus 12 palabras', { exact: true })).toBeVisible({ timeout: 20_000 });
      };

      await openRecovery();

      await expectCenteredAction(recovery.getByRole('link', { name: 'Crear mi llave de acceso', exact: true }));

      await fresh.route('**/api/auth/passkeys/vault-credentials', (route) =>
        route.fulfill({ json: { credentialIds: ['layout-test-passkey'] } }),
      );

      await openRecovery();

      await expectCenteredAction(recovery.getByRole('button', { name: 'Recuperar con huella o rostro', exact: true }));
    } finally {
      await fresh.close();
    }
  },
);

test(
  'aligns Account footer navigation at 360px in both languages, including admin access',
  { tag: '@session' },
  async ({ page }) => {
    const email = await verifyPasswordSignup(page);

    // The cross-origin handoff can outlast the default assertion timeout under shard load.
    await continueAfterSignup(page, { timeout: 15_000 });

    await page.setViewportSize({ width: 360, height: 740 });

    for (const [role, targetCount, maxRows] of [
      ['user', 4, 2],
      ['admin', 5, 3],
    ] as const) {
      await setAccountRole(email, role);

      for (const [locale, navigationName] of [
        ['es', 'Navegación principal'],
        ['en', 'Primary navigation'],
      ] as const) {
        await page.goto(surfacePath('app', `/${locale}/account`));

        const header = page.getByRole('banner');
        const nav = page.getByRole('main').getByRole('navigation', {
          name: navigationName,
          exact: true,
        });
        const targets = nav.getByRole('link').or(nav.getByRole('button'));

        await expect(header.getByRole('link')).toHaveCount(1);

        await expect(targets).toHaveCount(targetCount);

        await page.evaluate(() => document.fonts.ready);

        const rowCount = await targets.evaluateAll((elements) => {
          const rows: number[] = [];
          const first = elements[0].getBoundingClientRect().left;

          for (const element of elements) {
            const { height, width, x, y } = element.getBoundingClientRect();

            if (height < 44 || width < 44) {
              throw new Error(`Undersized navigation target: ${element.textContent?.trim()}`);
            }

            if (!rows.includes(y)) {
              if (x !== first) {
                throw new Error('A navigation row does not align with the first row');
              }

              rows.push(y);
            }
          }

          return rows.length;
        });

        expect(rowCount).toBeLessThanOrEqual(maxRows);

        await expectActionAligned(page.getByRole('heading', { level: 1 }), nav.getByRole('button'));
      }
    }
  },
);
