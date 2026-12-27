import type { Page } from '@playwright/test';

import { passkeyEntry } from './fixtures';

export async function openSignInMethods(page: Page, locale: 'en' | 'es' = 'en'): Promise<void> {
  if (!passkeyEntry) {
    return;
  }

  const label = locale === 'es' ? 'Google o contraseña' : 'Google or password';

  await page.getByRole('link', { name: label, exact: true }).click();
}

export async function pinSignInOnlyProviders(page: Page): Promise<void> {
  await page.route(
    (url) => url.hostname === 'auth.nive.localhost' && url.pathname === '/auth/providers',
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });

      if (!response.ok()) {
        await route.fulfill({ response });

        return;
      }

      const providers: { combinedPasskeySignIn?: true } = await response.json();

      delete providers.combinedPasskeySignIn;

      await route.fulfill({ response, json: providers });
    },
  );
}
