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

async function expectCenteredAction(action: Locator, singleLine: boolean): Promise<void> {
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
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        lines: Array.from(range.getClientRects(), ({ x, y, width, height }) => ({ x, y, width, height })),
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
    const inset = parseFloat(spinner.insetInlineEnd);
    const spinnerStart =
      element.getBoundingClientRect().right -
      parseFloat(getComputedStyle(element).borderInlineEndWidth) -
      inset -
      parseFloat(spinner.width);

    if (original === null) {
      element.removeAttribute('aria-busy');
    } else {
      element.setAttribute('aria-busy', original);
    }

    return { before, during, spinnerStart, inset, original };
  });

  if (singleLine) {
    expect(geometry.before.lines).toHaveLength(1);
  }

  expect(geometry.before.centered).toBeLessThanOrEqual(1);

  if (!geometry.during) {
    return;
  }

  expect(geometry.original).toBe('false');
  expect(geometry.during).toEqual(geometry.before);
  expect(geometry.inset).toBeGreaterThanOrEqual(8);
  expect(geometry.spinnerStart).toBeGreaterThan(geometry.during.textRight);
}

async function expectCenteredActionAtMobileWidths(action: Locator): Promise<void> {
  for (const width of [320, 360]) {
    await action.page().setViewportSize({ width, height: 740 });

    await expectCenteredAction(action, width === 360);
  }
}

test(
  'keeps Spanish passkey labels clear of the loader at 320px and 360px',
  {
    tag: ['@sign-up', '@recovery'],
  },
  async ({ page, browser, baseURL }) => {
    await page.setViewportSize({ width: 360, height: 740 });

    await page.goto(surfacePath('vault', '/app/es/passkey/sign-up'));

    await expectCenteredActionAtMobileWidths(page.getByRole('button', { name: 'Crear mi cuenta', exact: true }));

    const email = await signup(page);

    await page.goto(surfacePath('vault', '/app/en/personal'));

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

      const recoveryUrl = surfacePath('vault', `/app/es/vault/pairing?${query}`);
      const openRecovery = async () => {
        await recovery.goto(recoveryUrl);

        await recovery.getByRole('button', { name: 'Recupera tu bóveda', exact: true }).click();

        await expect(recovery.getByLabel('Tus 12 palabras', { exact: true })).toBeVisible({ timeout: 20_000 });
      };

      await openRecovery();

      await expectCenteredActionAtMobileWidths(
        recovery.getByRole('link', { name: 'Crear mi llave de acceso', exact: true }),
      );

      await fresh.route('**/api/auth/passkeys/vault-credentials', (route) =>
        route.fulfill({ json: { credentialIds: ['layout-test-passkey'] } }),
      );

      await openRecovery();

      await expectCenteredActionAtMobileWidths(
        recovery.getByRole('button', { name: 'Recuperar con huella o rostro', exact: true }),
      );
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

        const back = page.getByRole('main').getByRole('link', { name: /^(Back to menu|Volver al menú)$/ });
        const geometry = await Promise.all(
          [
            header.getByRole('img', { name: 'Nive' }),
            header.getByRole('navigation'),
            back,
            page.getByRole('heading', { level: 1 }),
          ].map((locator) => locator.boundingBox()),
        );
        const [logo, language, backLink, heading] = geometry;

        expect(Math.abs(logo!.y + logo!.height / 2 - (language!.y + language!.height / 2))).toBeLessThan(1);
        expect(logo!.width).toBe(36);
        expect(backLink!.x).toBeCloseTo(heading!.x);
        expect(backLink!.y).toBeGreaterThan(language!.y + language!.height);
        expect(heading!.y).toBeGreaterThan(backLink!.y + backLink!.height);

        await expect(header.getByRole('navigation').getByRole('link')).toHaveCount(1);

        await expect(header.locator('[data-theme-switcher]')).toBeEnabled();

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
