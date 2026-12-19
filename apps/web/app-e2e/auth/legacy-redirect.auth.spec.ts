import { expect, surfaceURL, test } from './support/fixtures';

test('routes legacy, apex and localized URLs to their owning hosts', { tag: '@gateway' }, async ({ page, baseURL }) => {
  const vault = baseURL!;
  const redirect = { maxRedirects: 0 };

  for (const [source, target] of [
    ['/en/help/?q=example', surfaceURL(vault, 'site', '/en/help/?q=example')],
    ['/app/es/personal?example=1', new URL('/es/personal?example=1', vault).href],
    ['/app/en/auth/sign-in/password', surfaceURL(vault, 'auth', '/en/auth/sign-in/password')],
    ['/api/vault/profile', new URL('/api/vault/profile', vault).href],
  ]) {
    const response = await page.request.get(surfaceURL(vault, 'legacy', source), redirect);

    expect(response.status()).toBe(301);
    expect(response.headers()['location']).toBe(target);
    expect(response.headers()['set-cookie']).toBeUndefined();
  }

  const apex = await page.request.get(surfaceURL(vault, 'apex', '/es/'), redirect);

  expect(apex.status()).toBe(301);
  expect(apex.headers()['location']).toBe(surfaceURL(vault, 'site', '/es/'));

  await page.goto(surfaceURL(vault, 'legacy', '/vault-migration?lang=es'));

  await expect(page.getByRole('heading', { name: 'Copia tu bóveda' })).toBeVisible();

  const closed = await page.request.get(surfaceURL(vault, 'auth', '/es/personal'), redirect);

  expect(closed.status()).toBe(404);
});
