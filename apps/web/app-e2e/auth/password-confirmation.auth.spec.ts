import { readMailCode } from '@visomi-stack/dev-testing';

import {
  expect,
  test,
  signup,
  expireAuthentication,
  password as existingPassword,
  surfacePath,
} from './support/fixtures';

const area = { tag: '@pwd-auth' };

for (const locale of ['en', 'es']) {
  test(
    `${locale} password confirmation keeps its context and discards a cancelled draft`,
    area,
    async ({ page }, info) => {
      const email = await signup(page);

      await expireAuthentication(email);

      await page.setViewportSize({ width: 390, height: 844 });

      await page.goto(surfacePath('app', `/${locale}/security/password`));

      const spanish = locale === 'es';
      const password = page.getByLabel(spanish ? 'Nueva contraseña' : 'New password', { exact: true });
      const draft = 'Synthetic cancelled password 42!';

      await password.fill(draft);

      await page.getByRole('button', { name: spanish ? 'Guardar contraseña' : 'Save password', exact: true }).click();

      const heading = page.getByRole('heading', {
        name: spanish ? 'Confirma tu identidad' : 'Confirm your identity',
        exact: true,
      });

      await expect(heading).toBeVisible();

      await expect(heading).toBeFocused();

      await expect(page).toHaveURL(surfacePath('app', `/${locale}/security/password`));

      await expect(password).toHaveCount(0);

      await expect(page.locator('a[href*="/auth/reauthenticate"]')).toBeVisible();

      const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));

      expect(storage).not.toContain(draft);

      await page.evaluate(() => document.fonts.ready);

      const textFits = await heading.evaluate((element) => {
        const range = document.createRange();

        range.selectNodeContents(element);
        const bounds = range.getBoundingClientRect();

        return bounds.left >= 0 && bounds.right <= document.documentElement.clientWidth;
      });

      expect(textFits).toBe(true);

      await page.screenshot({ path: info.outputPath(`password-confirmation-${locale}.png`), animations: 'disabled' });

      await page.getByRole('button', { name: spanish ? 'Cancelar' : 'Cancel', exact: true }).click();

      await expect(password).toHaveValue('');

      await expect(page.getByRole('heading', { level: 1 })).toBeFocused();

      await page.reload();

      await expect(password).toHaveValue('');
    },
  );

  test(
    `${locale} separates identity confirmation, saving and the completed password change`,
    area,
    async ({ page }, info) => {
      const email = await signup(page);

      await expireAuthentication(email);

      await page.setViewportSize({ width: 390, height: 844 });

      await page.emulateMedia({ colorScheme: locale === 'es' ? 'dark' : 'light', reducedMotion: 'reduce' });

      // An alternate method keeps the current-password form collapsed; verification and saving use the real API.
      await page.route('**/auth/methods', async (route) => {
        const response = await route.fetch();
        const methods = await response.json();

        await route.fulfill({
          response,
          json: { ...methods, passkeys: [{ id: 'synthetic-passkey', combined: true, label: 'Synthetic passkey' }] },
        });
      });

      let changes = 0;
      let release!: () => void;
      const saving = new Promise<void>((resolve) => {
        release = resolve;
      });

      await page.route('**/api/auth/password/change', async (route) => {
        changes++;

        if (changes === 2) {
          await saving;
        }

        await route.continue();
      });

      await page.goto(surfacePath('app', `/${locale}/security/password`));

      const copy = passwordCopy(locale);
      const newPassword = page.getByLabel(copy.newPassword, { exact: true });

      await newPassword.fill('Synthetic updated password 42!');

      await page.getByRole('button', { name: copy.save, exact: true }).click();

      const confirm = page.locator('a[href*="/auth/reauthenticate"]');

      await expect(page.getByRole('heading', { name: copy.confirmIdentity, exact: true })).toBeFocused();

      await confirm.click();

      await expect(page).toHaveURL(
        (url) =>
          url.hostname === 'auth.nive.localhost' &&
          url.pathname === `/${locale}/auth/reauthenticate` &&
          url.searchParams.get('returnTo') === '/security/password',
      );

      const currentPassword = page.getByLabel(copy.currentPassword, { exact: true });

      await expect(currentPassword).toBeHidden();

      const choice = page.locator('app-reauthenticate summary');

      await expect(choice).toHaveText(copy.useCurrentPassword);

      await page.evaluate(() => document.fonts.ready);

      await page.screenshot({ path: info.outputPath('choose-method.png'), animations: 'disabled' });

      await choice.focus();

      await page.keyboard.press('Space');

      await page.keyboard.press('Tab');

      await expect(currentPassword).toBeFocused();

      await currentPassword.fill(existingPassword);

      await page.getByRole('button', { name: copy.continue, exact: true }).click();

      const verification = page.getByLabel(copy.verificationCode, { exact: true });

      await expect(verification).toBeVisible();

      const code = await readMailCode(email);

      await verification.fill(code);

      await page.getByRole('button', { name: copy.verify, exact: true }).click();

      await expect(page).toHaveURL(surfacePath('app', `/${locale}/security/password`));

      await expect(newPassword).toHaveValue('');

      await newPassword.fill('Synthetic updated password 42!');

      await page.getByRole('button', { name: copy.save, exact: true }).click();

      try {
        const saveButton = page.getByRole('button', { name: copy.save, exact: true });

        await expect(saveButton).toBeDisabled();

        await expect(saveButton).toHaveAttribute('aria-busy', 'true');
      } finally {
        release();
      }

      const success = page.getByRole('heading', {
        name: copy.saved,
        exact: true,
      });

      await expect(success).toBeFocused();

      await expect(page.getByRole('button', { name: copy.save, exact: true })).toHaveCount(0);

      await expect(page.getByRole('button', { name: copy.remove, exact: true })).toHaveCount(0);

      await expect(newPassword).toHaveCount(0);

      const back = page.getByRole('link', { name: copy.back, exact: true });

      await expect(back).toHaveAttribute('href', `/${locale}/security`);

      const target = await back.boundingBox();

      expect(target!.height).toBeGreaterThanOrEqual(44);

      expect(changes).toBe(2);

      await page.screenshot({ path: info.outputPath('password-saved.png'), animations: 'disabled' });

      await page.getByRole('button', { name: copy.changeAgain, exact: true }).click();

      await expect(newPassword).toHaveValue('');

      await expect(page.getByRole('heading', { name: copy.manage, exact: true })).toBeFocused();

      expect(changes).toBe(2);
    },
  );
}

function passwordCopy(locale: string) {
  return locale === 'es'
    ? {
        newPassword: 'Nueva contraseña',
        save: 'Guardar contraseña',
        currentPassword: 'Contraseña actual',
        confirmIdentity: 'Confirma tu identidad',
        useCurrentPassword: 'Usar tu contraseña actual',
        continue: 'Continuar',
        verificationCode: 'Código de verificación',
        verify: 'Verificar',
        saved: 'Contraseña guardada',
        remove: 'Eliminar contraseña',
        back: 'Volver a seguridad',
        changeAgain: 'Volver a cambiar la contraseña',
        manage: 'Administrar contraseña',
      }
    : {
        newPassword: 'New password',
        save: 'Save password',
        currentPassword: 'Current password',
        confirmIdentity: 'Confirm your identity',
        useCurrentPassword: 'Use your current password',
        continue: 'Continue',
        verificationCode: 'Verification code',
        verify: 'Verify',
        saved: 'Password saved',
        remove: 'Remove password',
        back: 'Back to security',
        changeAgain: 'Change password again',
        manage: 'Manage password',
      };
}
