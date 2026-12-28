import { expect, signup, test } from './support/fixtures';
import { firstDocument } from './support/session-reload';

test('keeps the session when opening Home from another site and reloading', { tag: '@session' }, async ({ page }) => {
  await signup(page);

  const home = new URL('/app/en/home', page.url()).href;
  const welcome = new URL('/app/en/welcome', page.url()).href;
  const source = 'http://127.0.0.1/visit-home';

  // The app uses localhost. A different port on localhost would still be same-site.
  await page.route(source, (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<a href="${home}">Open Home</a>` }),
  );

  await page.goto(source);

  const [document] = await Promise.all([
    firstDocument(page, home),
    page.getByRole('link', { name: 'Open Home', exact: true }).click(),
  ]);
  const heading = page.getByRole('heading', { name: /^(Your plan|Create your vault|Create a PIN)$/ });

  expect(document.status()).toBe(200);

  await expect(page).toHaveURL(welcome);

  await expect(heading).toBeVisible();

  const [reloaded] = await Promise.all([firstDocument(page, welcome), page.reload()]);

  expect(reloaded.status()).toBe(200);

  await expect(page).toHaveURL(welcome);

  await expect(heading).toBeVisible();
});
