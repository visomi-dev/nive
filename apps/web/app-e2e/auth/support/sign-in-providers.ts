import type { Page } from '@playwright/test';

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
