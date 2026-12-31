import { expect, type Page } from '@playwright/test';

export async function openPasswordSignIn(page: Page, locale: 'en' | 'es' = 'en'): Promise<void> {
  const label = locale === 'es' ? 'Usar contraseña' : 'Use a password';
  const google = locale === 'es' ? 'Continuar con Google' : 'Continue with Google';

  // The synthetic provider loads after hydration and moves the password link.
  await expect(page.getByRole('button', { name: google, exact: true })).toBeVisible();

  await page.getByRole('link', { name: label, exact: true }).click();

  await expect(page).toHaveURL((url) => url.pathname === `/app/${locale}/auth/sign-in/password`);

  // Until the page is hydrated, its links load a new document instead of moving inside the app.
  await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

  // Angular clears ngh before the first render that lets later navigation move focus.
  await expect(page.locator('[data-theme-switcher]')).toBeEnabled();
}
