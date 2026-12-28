import type { Locator, Page } from '@playwright/test';

import { authSurface, expect, test } from './support/fixtures';

type AuthLink = {
  href: string;
  alignment?: 'row' | 'account';
};

const row = (href: string): AuthLink => ({ href, alignment: 'row' });

test.use({ serviceWorkers: 'block' });

for (const [locale, passwordLabel] of [
  ['en', 'Use a password'],
  ['es', 'Usar contraseña'],
]) {
  const authPath = (path: string) => `/${locale}/auth/${path}`;

  test(
    `${locale}: authentication links keep their hierarchy and destinations`,
    { tag: ['@sign-in', '@sign-up', '@i18n'] },
    async ({ page }, testInfo) => {
      const surface = authSurface(testInfo);
      const vault = String(testInfo.project.metadata['vaultOrigin']);
      const authUrl = (path: string) => new URL(authPath(path), surface).href;
      const vaultUrl = (path: string) => new URL(`/${locale}/passkey/${path}`, vault).href;
      const signUp = vaultUrl('sign-up');
      const entry = vaultUrl('sign-in');
      const recovery = vaultUrl('recovery');
      const main = page.getByRole('main');
      const title = main.getByRole('heading', { level: 1 });
      const links = main.getByRole('link');
      const submit = main.locator('button[type="submit"]');

      // Reuse same-origin client navigation so the visual matrix stays within the SSR request limit.
      await page.goto(authUrl('sign-up'));

      for (const theme of ['light', 'dark'] as const) {
        for (const width of [375, 1440]) {
          await page.setViewportSize({ width, height: 900 });

          await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });

          const checkPage = async (
            url: string,
            name: string,
            destinations: readonly AuthLink[],
            primary?: Locator,
            minimumGap = 0,
          ) => {
            await expect(page).toHaveURL(url);

            await expect(title).toBeVisible();

            await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

            await page.evaluate(() => document.fonts.ready);

            const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

            expect(fits).toBe(true);

            await expect(main.locator('form').getByRole('link')).toHaveCount(0);

            await checkLinks(title, links, destinations, primary, minimumGap);

            await page.screenshot({
              path: testInfo.outputPath(`${locale}-${theme}-${width}-${name}.png`),
              fullPage: true,
            });
          };

          // Without a session API, both vault entry pages retain their password-only alternative.
          await checkPage(
            signUp,
            'passkey-sign-up',
            [row(authUrl('sign-up/password')), { href: entry, alignment: 'account' }],
            submit,
          );

          await expect(links.first()).toHaveAccessibleName(passwordLabel);

          await followLink(page, authUrl('sign-up/password'));

          await checkPage(
            authUrl('sign-up/password'),
            'sign-up-password',
            [row(signUp), { href: authPath('sign-in'), alignment: 'account' }],
            submit,
          );

          await followLink(page, signUp);

          await followLink(page, entry);

          await checkPage(
            entry,
            'passkey-sign-in',
            [row(authUrl('sign-in/password')), row(recovery), { href: signUp }],
            main.getByRole('button'),
          );

          await expect(links.first()).toHaveAccessibleName(passwordLabel);

          await followLink(page, recovery);

          // Vault recovery requires its API to offer the Auth link.
          await page.goto(authUrl('recovery'));

          await checkPage(
            authUrl('recovery'),
            'recovery',
            ['device-approval', 'forgot-password', 'sign-in'].map((path) => ({ href: authPath(path) })),
            submit,
            12,
          );

          await followLink(page, authPath('forgot-password'));

          await checkPage(authUrl('forgot-password'), 'forgot-password', [{ href: authPath('sign-in') }], submit);

          await followLink(page, authPath('sign-in'));

          // With no session API the client guard cannot redirect, but the document request still must.
          await page.reload();

          await expect(page).toHaveURL(entry);

          await followLink(page, authUrl('sign-in/password'));

          await checkPage(
            authUrl('sign-in/password'),
            'sign-in-password',
            [row(entry), row(authPath('forgot-password'))],
            submit,
          );

          await checkPasswordFocus(page, submit, links);

          await expect(page).toHaveURL(authUrl('forgot-password'));

          await page.goto(authUrl('sign-in/other'));

          // The sign-in chooser shows its retry state when the session API is unavailable.
          await checkPage(authUrl('sign-in/other'), 'sign-in-other', []);

          await page.goto(authUrl('sign-up/other'));

          await checkPage(authUrl('sign-up/other'), 'sign-up-other', [row(authPath('sign-up/password')), row(signUp)]);

          await followLink(page, signUp);
        }
      }
    },
  );
}

async function checkPasswordFocus(page: Page, submit: Locator, links: Locator): Promise<void> {
  const password = page.locator('#account-password');
  const email = page.locator('#password-email');

  await email.fill('synthetic@example.test');

  await password.fill('synthetic test passphrase');

  const fieldBox = await visibleBox(password);
  const submitBox = await visibleBox(submit);

  expect(submitBox.y - (fieldBox.y + fieldBox.height)).toBeGreaterThanOrEqual(12);

  await password.focus();

  await page.keyboard.press('Tab');

  await expect(page.locator('button[aria-controls="account-password"]')).toBeFocused();

  await page.keyboard.press('Tab');

  await expect(submit).toBeFocused();

  const orderedLinks = await links.all();

  for (const link of orderedLinks) {
    await page.keyboard.press('Tab');

    await expect(link).toBeFocused();

    const outlineWidth = await link.evaluate((element) => Number.parseFloat(getComputedStyle(element).outlineWidth));

    expect(outlineWidth).toBeGreaterThan(0);

    await expect(link).toHaveCSS('outline-style', 'solid');
  }

  await expect(email).toHaveValue('synthetic@example.test');

  await expect(password).toHaveValue('synthetic test passphrase');

  await page.keyboard.press('Enter');
}

async function checkLinks(
  title: Locator,
  links: Locator,
  destinations: readonly AuthLink[],
  primary?: Locator,
  minimumGap = 0,
): Promise<void> {
  await expect(links).toHaveCount(destinations.length);

  const { left: titleX } = await textBounds(title);
  let previousBottom: number | undefined;

  if (primary) {
    const primaryBox = await visibleBox(primary);

    previousBottom = primaryBox.y + primaryBox.height;
  }

  for (const [index, { href, alignment }] of destinations.entries()) {
    const link = links.nth(index);

    await expect(link).toHaveAttribute('href', href);

    const box = await visibleBox(link);

    expect(box.height).toBeGreaterThanOrEqual(44);

    if (alignment === 'account') {
      const line = link.locator('..');
      const lineBox = await visibleBox(line);
      const text = await textBounds(line);

      expect(Math.abs(lineBox.x - titleX)).toBeLessThanOrEqual(1);

      expect(Math.abs(text.left + text.width / 2 - (lineBox.x + lineBox.width / 2))).toBeLessThanOrEqual(1);
    } else {
      if (alignment === 'row') {
        await expect(link).toHaveClass(/\bworkspace-row\b/);
      }

      const text = await textBounds(link);
      const linkX = alignment === 'row' ? box.x : text.left;

      expect(Math.abs(linkX - titleX)).toBeLessThanOrEqual(1);
    }

    if (previousBottom !== undefined) {
      expect(box.y - previousBottom).toBeGreaterThanOrEqual(index === 0 ? 0 : minimumGap);
    }

    previousBottom = box.y + box.height;
  }
}

async function visibleBox(locator: Locator) {
  await expect(locator).toBeVisible();

  const box = await locator.boundingBox();

  if (!box) {
    throw new Error('Authentication control has no layout box');
  }

  return box;
}

function textBounds(locator: Locator): Promise<{ left: number; width: number }> {
  return locator.evaluate((element) => {
    const range = document.createRange();

    range.selectNodeContents(element);

    const { left, width } = range.getBoundingClientRect();

    return { left, width };
  });
}

async function followLink(page: Page, href: string): Promise<void> {
  const destination = new URL(href, page.url()).href;

  await page.getByRole('main').locator(`a[href="${href}"]`).click();

  await expect(page).toHaveURL(destination);
}
