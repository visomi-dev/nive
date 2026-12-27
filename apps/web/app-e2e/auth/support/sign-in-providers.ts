import type { Page } from '@playwright/test';

export async function openSignInMethods(page: Page, locale: 'en' | 'es' = 'en'): Promise<void> {
  const label = locale === 'es' ? 'Google o contraseña' : 'Google or password';

  await page.getByRole('link', { name: label, exact: true }).click();
}
