import { expect, type Page } from '@playwright/test';

export async function openSignInMethods(page: Page, locale: 'en' | 'es' = 'en'): Promise<void> {
  const label = locale === 'es' ? 'Google o contraseña' : 'Google or password';

  await page.getByRole('link', { name: label, exact: true }).click();

  await expect(page).toHaveURL((url) => url.pathname === `/${locale}/auth/sign-in/other`);

  // Until the page is hydrated, its links load a new document instead of moving inside the app.
  await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

  // Angular clears ngh before the first render that lets later navigation move focus.
  await expect(page.locator('[data-theme-switcher]')).toBeEnabled();
}
