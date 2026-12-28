import { confirmChange, confirmationCopy } from './support/change-confirmation';
import { button } from './support/combined-passkey';
import { expect, test, signup, expireAuthentication, surfacePath } from './support/fixtures';

const area = { tag: '@pwd-auth' };

for (const locale of ['en', 'es']) {
  const spanish = locale === 'es';
  const copy = {
    ...confirmationCopy(locale),
    change: spanish ? 'Cambiar contraseña' : 'Change password',
    newPassword: spanish ? 'Nueva contraseña' : 'New password',
    save: spanish ? 'Guardar contraseña' : 'Save password',
    saved: spanish ? 'Contraseña guardada' : 'Password saved',
    remove: spanish ? 'Eliminar contraseña' : 'Remove password',
    back: spanish ? 'Volver a seguridad' : 'Back to security',
    again: spanish ? 'Volver a cambiar la contraseña' : 'Change password again',
    manage: spanish ? 'Administrar contraseña' : 'Manage password',
  };

  test(`${locale} password confirmation keeps context and discards a cancelled draft`, area, async ({ page }, info) => {
    const email = await signup(page);

    await expireAuthentication(email);

    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto(surfacePath('app', `/${locale}/security/password`));

    const password = page.getByLabel(copy.newPassword, { exact: true });
    const draft = 'Synthetic cancelled password 42!';
    const heading = page.getByRole('heading', { name: copy.heading, exact: true });

    await button(page, copy.change).click();

    await expect(heading).toBeFocused();

    await expect(page).toHaveURL(surfacePath('app', `/${locale}/security/password`));

    await expect(password).toHaveCount(0);

    await expect(page.locator('a[href*="/auth/reauthenticate"]')).toHaveCount(0);

    await page.evaluate(() => document.fonts.ready);

    const textFits = await heading.evaluate((element) => {
      const range = document.createRange();

      range.selectNodeContents(element);
      const bounds = range.getBoundingClientRect();

      return bounds.left >= 0 && bounds.right <= document.documentElement.clientWidth;
    });

    expect(textFits).toBe(true);

    await expect(button(page, copy.confirm)).toBeVisible();

    await page.screenshot({ path: info.outputPath(`password-confirmation-${locale}.png`), animations: 'disabled' });

    await confirmChange(page, { email }, locale);

    await password.fill(draft);

    const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));

    expect(storage).not.toContain(draft);

    await button(page, copy.cancel).click();

    await expect(password).toHaveCount(0);

    await expect(page.getByRole('heading', { name: copy.manage })).toBeFocused();

    await page.reload();

    await expect(password).toHaveCount(0);
  });

  test(`${locale} separates confirmation, saving and the completed password change`, area, async ({ page }, info) => {
    const email = await signup(page);

    await expireAuthentication(email);

    await page.setViewportSize({ width: 390, height: 844 });

    await page.emulateMedia({ colorScheme: spanish ? 'dark' : 'light', reducedMotion: 'reduce' });

    let changes = 0;
    let release!: () => void;
    const saving = new Promise<void>((resolve) => {
      release = resolve;
    });

    await page.route('**/api/auth/password/change', async (route) => {
      changes++;

      await saving;

      await route.continue();
    });

    await page.goto(surfacePath('app', `/${locale}/security/password`));

    const newPassword = page.getByLabel(copy.newPassword, { exact: true });

    await button(page, copy.change).click();

    await expect(page.getByRole('heading', { name: copy.heading, exact: true })).toBeFocused();

    await expect(newPassword).toHaveCount(0);

    expect(changes).toBe(0);

    await confirmChange(page, { email }, locale);

    await expect(page).toHaveURL(surfacePath('app', `/${locale}/security/password`));

    await expect(page.getByRole('heading', { name: copy.newPassword, exact: true })).toBeFocused();

    await expect(newPassword).toHaveValue('');

    await page.screenshot({ path: info.outputPath('password-entry.png'), animations: 'disabled' });

    await newPassword.fill('Synthetic updated password 42!');

    try {
      const save = button(page, copy.save);

      await save.click();

      await expect(save).toBeDisabled();

      await expect(save).toHaveAttribute('aria-busy', 'true');
    } finally {
      release();
    }

    await expect(page.getByRole('heading', { name: copy.saved, exact: true })).toBeFocused();

    await expect(button(page, copy.save)).toHaveCount(0);

    await expect(button(page, copy.remove)).toHaveCount(0);

    await expect(newPassword).toHaveCount(0);

    const back = page.getByRole('link', { name: copy.back, exact: true });

    await expect(back).toHaveAttribute('href', `/app/${locale}/security`);

    const target = await back.boundingBox();

    expect(target!.height).toBeGreaterThanOrEqual(44);
    expect(changes).toBe(1);

    await page.screenshot({ path: info.outputPath('password-saved.png'), animations: 'disabled' });

    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });

    await expect(page.locator('.dark')).toHaveCount(0);

    await page.screenshot({ path: info.outputPath(`password-saved-${locale}-light.png`), animations: 'disabled' });

    await button(page, copy.again).click();

    await expect(newPassword).toHaveCount(0);

    await expect(page.getByRole('heading', { name: copy.manage, exact: true })).toBeFocused();

    expect(changes).toBe(1);

    await button(page, copy.remove).click();

    await page.screenshot({ path: info.outputPath(`password-removal-warning-${locale}.png`), animations: 'disabled' });

    await button(page, spanish ? 'Confirmar' : 'Confirm removal').click();

    await expect(button(page, copy.confirm)).toBeVisible();

    await page.screenshot({ path: info.outputPath(`password-removal-confirm-${locale}.png`), animations: 'disabled' });
  });
}
