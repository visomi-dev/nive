import { readMailCode } from '@visomi-stack/dev-testing';

import { address, completeAuthRequest, expect, password, test } from './support/fixtures';

const locales = [
  {
    locale: 'en',
    title: 'Set up your personal finances',
    create: 'Create an account',
    codeLabel: 'Verification code',
    agent: 'Connect my agent',
    web: 'Set up on the web',
    install: 'Install the runtime',
  },
  {
    locale: 'es',
    title: 'Configura tus finanzas personales',
    create: 'Crear una cuenta',
    codeLabel: 'Código de verificación',
    agent: 'Conectar mi agente',
    web: 'Configurar en la web',
    install: 'Instala el entorno local',
  },
];

for (const { locale, title, create, codeLabel, agent, web, install } of locales) {
  test(
    `offers a keyboard-accessible first use in ${locale} only after verified registration`,
    { tag: '@welcome' },
    async ({ page }) => {
      const email = address();

      await page.setViewportSize({ width: 390, height: 844 });

      await page.emulateMedia({ reducedMotion: 'reduce' });

      await page.goto(`/app/${locale}/auth/sign-up/password`);

      await page.locator('input[type="email"]').fill(email);

      await page.locator('#account-password').fill(password);

      await completeAuthRequest(page, 'password/sign-up', () =>
        page.getByRole('button', { name: create, exact: true }).click(),
      );

      const heading = page.getByRole('heading', { name: title, exact: true });
      const code = page.getByLabel(codeLabel, { exact: true });

      await expect(code).toBeVisible();

      await expect(heading).toHaveCount(0);

      const verifyCode = await readMailCode(email);

      await completeAuthRequest(page, 'email/verify', () => code.fill(verifyCode));

      await expect(page).toHaveURL(`/app/${locale}/welcome`);

      await expect(heading).toBeFocused();

      const overflows = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);

      expect(overflows).toBe(false);

      const illustrations = page.locator('app-welcome svg');

      await expect(illustrations).toHaveCount(2);

      await expect(illustrations.locator('.connection').first()).toHaveCSS('animation-name', 'none');

      await page.keyboard.press('Tab');

      await expect(page.getByRole('link', { name: agent, exact: true })).toBeFocused();

      await expect(page.getByRole('link', { name: web, exact: true })).toBeVisible();

      await page.keyboard.press('Enter');

      await expect(page.getByRole('heading', { name: install, exact: true })).toBeFocused();

      await page.goto(`/app/${locale}/welcome`);

      await expect(page).toHaveURL(`/app/${locale}/home`);

      await expect(heading).toHaveCount(0);
    },
  );
}
