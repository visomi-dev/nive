import type { Locator, Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expectActionAligned } from './support/action-layout';
import { expect, test, address, password, signup, continueAfterSignup, surfacePath } from './support/fixtures';

async function separated(first: Locator, second: Locator, horizontal = false): Promise<void> {
  await expect
    .poll(async () => {
      const [before, after] = await Promise.all([first.boundingBox(), second.boundingBox()]);

      if (!before || !after) {
        return -1;
      }

      return horizontal ? after.x - before.x - before.width : after.y - before.y - before.height;
    })
    .toBeGreaterThanOrEqual(12);
}

async function reviewSizes(page: Page, check: () => Promise<void>): Promise<void> {
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });

    for (const dark of [false, true]) {
      const toggle = page.locator('button[app-theme-switcher]');

      await expect(toggle).toBeEnabled();

      const selected = await toggle.getAttribute('aria-pressed');

      if (selected !== String(dark)) {
        await toggle.click();
      }

      await expect(toggle).toHaveAttribute('aria-pressed', String(dark));

      await page.evaluate(() => document.fonts.ready);

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

      expect(overflow).toBeLessThanOrEqual(1);

      await check();
    }
  }
}

test(
  'keeps access actions separated, password controls usable and language changes explicit',
  { tag: ['@sign-in', '@sign-up', '@pwd-auth'] },
  async ({ page }) => {
    await page.goto(surfacePath('auth', '/app/es/auth/sign-up/password'));

    await expect(page.getByRole('navigation', { name: 'Idioma', exact: true }).getByRole('link')).toHaveText('English');

    await expect(page.getByRole('link', { name: 'Español', exact: true })).toHaveCount(0);

    const input = page.locator('#account-password');
    const toggle = page.getByRole('button', { name: 'Mostrar u ocultar contraseña', exact: true });

    await input.fill(password);

    await reviewSizes(page, async () => {
      await expectActionAligned(
        page.getByRole('heading', { level: 1 }),
        page.getByRole('link', { name: 'Usar huella, rostro o PIN', exact: true }),
      );

      const bounds = await toggle.boundingBox();

      expect(bounds?.height).toBeGreaterThanOrEqual(44);

      await toggle.click();

      await expect(input).toHaveAttribute('type', 'text');

      await expect(input).toHaveValue(password);

      await toggle.click();

      await expect(input).toHaveAttribute('type', 'password');
    });

    await page.goto(surfacePath('auth', '/app/en/auth/reset-password'));

    await expect(page.getByRole('status').filter({ hasText: 'We couldn’t resume verification.' })).toContainText(
      'We couldn’t resume verification.',
    );

    await reviewSizes(page, async () => {
      const bounds = await page.getByRole('link', { name: 'Start again', exact: true }).boundingBox();

      expect(bounds?.height).toBeGreaterThanOrEqual(44);
    });

    await page.goto(surfacePath('auth', '/app/en/auth/sign-up/password'));

    const email = address();

    await page.getByLabel('Email address', { exact: true }).fill(email);

    await page.getByLabel('Password', { exact: true }).fill(password);

    await page.getByRole('button', { name: 'Create an account', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Check your email', exact: true })).toBeVisible();

    await reviewSizes(page, async () => {
      const codeInput = page.locator('app-code-entry app-pin-input');

      await expect(page.getByRole('button', { name: 'Verify', exact: true })).toHaveCount(0);

      const resend = page.getByRole('button', { name: /Send a new code/ });
      const exit = page.getByRole('button', { name: 'Sign out', exact: true });

      await expectActionAligned(page.getByRole('heading', { level: 1 }), resend);

      await expectActionAligned(page.getByRole('heading', { level: 1 }), exit);

      await separated(codeInput, resend);

      await separated(resend, exit);

      await exit.scrollIntoViewIfNeeded();

      await expect(exit).toBeInViewport();
    });

    const code = await readMailCode(email);
    const incorrect = ((Number(code) + 1) % 1_000_000).toString().padStart(6, '0');

    await page.getByLabel('Verification code', { exact: true }).fill(incorrect);

    await expect(page.getByRole('alert')).toContainText('We couldn’t verify these details.');

    await expect(page.getByLabel('Verification code', { exact: true })).not.toHaveAttribute('aria-invalid', 'true');

    await expect(page.getByText('Complete this field.', { exact: true })).toBeHidden();

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    await continueAfterSignup(page);
  },
);

test(
  'keeps security navigation apart from actions and groups destructive confirmations',
  { tag: '@security-ui' },
  async ({ page }) => {
    await signup(page);

    await page.goto(surfacePath('app', '/app/en/security'));

    await reviewSizes(page, async () => {
      const hierarchy = await page.locator('main').evaluate((main) => {
        const titleSize = Number.parseFloat(getComputedStyle(main.querySelector('h1')!).fontSize);

        return [...main.querySelectorAll('h2')].every(
          (heading) => Number.parseFloat(getComputedStyle(heading).fontSize) < titleSize,
        );
      });

      expect(hierarchy).toBe(true);
    });

    for (const [path, role, action] of [
      ['totp', 'button', 'Set up authenticator'],
      ['recovery-codes', 'button', 'Replace backup codes'],
      ['password', 'button', 'Remove password'],
    ] as const) {
      await page.goto(surfacePath('app', `/app/en/security/${path}`));

      const primaryAction = page.getByRole(role, { name: action, exact: true });

      await expect(primaryAction).toBeEnabled();

      await reviewSizes(page, async () => {
        const back = page.getByRole('link', { name: 'Back to security', exact: true });

        await separated(primaryAction, back);

        if (path !== 'password') {
          return;
        }

        const title = page.getByRole('heading', { level: 1 });

        await expectActionAligned(title, primaryAction);

        await expectActionAligned(title, back);
      });
    }

    await page.goto(surfacePath('app', '/app/en/security'));

    await page.getByRole('link', { name: 'Manage passkey', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('vault', '/app/en/vault/passkeys'));

    await expect(page.getByRole('link', { name: 'Create my passkey', exact: true })).toHaveAttribute(
      'href',
      '/app/en/vault/passkeys/create',
    );

    await page.route('**/api/auth/providers', (route) =>
      route.fulfill({
        json: { passkey: true, password: true, totp: true, google: { enabled: false, clientId: null } },
      }),
    );

    await page.goto(surfacePath('app', '/app/en/security/google'));

    await expect(
      page.getByRole('status').filter({ hasText: 'You can’t sign in with Google right now.' }),
    ).toContainText('You can’t sign in with Google right now.');

    await page.goto(surfacePath('app', '/app/en/security/recovery-codes'));

    await page.getByRole('button', { name: 'Replace backup codes', exact: true }).click();

    await expect(page.getByRole('button', { name: 'Replace backup codes', exact: true })).toHaveAttribute(
      'aria-expanded',
      'true',
    );

    await reviewSizes(page, async () => {
      const confirm = page.getByRole('button', { name: 'Confirm', exact: true });
      const cancel = page.getByRole('button', { name: 'Cancel', exact: true });

      await separated(confirm, cancel, page.viewportSize()!.width >= 640);

      await separated(cancel, page.getByRole('link', { name: 'Back to security', exact: true }));

      await cancel.focus();

      await cancel.scrollIntoViewIfNeeded();

      const navigation = page.getByRole('navigation', { name: 'Primary navigation', exact: true });

      const [button, bar] = await Promise.all([cancel.boundingBox(), navigation.boundingBox()]);

      expect(button!.y + button!.height).toBeLessThanOrEqual(bar!.y);
      expect(button!.y + button!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
    });

    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    await expect(page.getByRole('button', { name: 'Replace backup codes', exact: true })).toBeFocused();
  },
);
