import type { Locator, Page } from '@playwright/test';

import { expect, test } from './support/fixtures';

type AuthLink = {
  href: string;
  alignment?: 'row' | 'center';
};

const row = (href: string): AuthLink => ({ href, alignment: 'row' });

test.use({ serviceWorkers: 'block' });

for (const [locale, passwordLabel, privacyLabel] of [
  ['en', 'Use a password', 'Privacy'],
  ['es', 'Usar contraseña', 'Privacidad'],
]) {
  const vaultPath = (path: string) => `/app/${locale}/passkey/${path}`;
  const authPath = (path: string) => `/app/${locale}/auth/${path}`;

  test(
    `${locale}: authentication links keep their hierarchy and destinations`,
    { tag: ['@sign-in', '@sign-up', '@i18n'] },
    async ({ page }, testInfo) => {
      const signUp = vaultPath('sign-up');
      const entry = vaultPath('sign-in');
      const recovery = vaultPath('recovery');
      const main = page.getByRole('main');
      const title = main.getByRole('heading', { level: 1 });
      const links = main.getByRole('link');
      const submit = main.locator('button[type="submit"]');

      // Reuse same-origin client navigation so the visual matrix stays within the SSR request limit.
      await page.goto(signUp);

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

            await expect(links).toHaveCount(destinations.length + 1);

            const privacy = links.last();

            await expect(main.getByRole('link', { name: privacyLabel, exact: true })).toHaveCount(1);

            await expect(privacy).toHaveAccessibleName(privacyLabel);

            await expect(privacy).toHaveAttribute('href', new URL(`/${locale}/privacy/`, page.url()).href);

            await expect(privacy).toHaveCSS('min-height', '44px');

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
            [row(authPath('sign-up/password')), { href: entry, alignment: 'center' }],
            submit,
          );

          await expect(links.first()).toHaveAccessibleName(passwordLabel);

          await followLink(page, authPath('sign-up/password'));

          await checkPage(
            authPath('sign-up/password'),
            'sign-up-password',
            [row(signUp), { href: authPath('sign-in'), alignment: 'center' }],
            submit,
          );

          await followLink(page, signUp);

          await followLink(page, entry);

          await checkPage(
            entry,
            'passkey-sign-in',
            [row(authPath('sign-in/password')), row(recovery), { href: signUp, alignment: 'center' }],
            main.getByRole('button'),
          );

          await expect(links.first()).toHaveAccessibleName(passwordLabel);

          await followLink(page, recovery);

          // Vault recovery requires its API to offer the Auth link.
          await page.goto(authPath('recovery'));

          await checkPage(
            authPath('recovery'),
            'recovery',
            ['device-approval', 'forgot-password', 'sign-in'].map((path) => ({ href: authPath(path) })),
            submit,
            12,
          );

          await followLink(page, authPath('forgot-password'));

          await checkPage(authPath('forgot-password'), 'forgot-password', [{ href: authPath('sign-in') }], submit);

          await followLink(page, authPath('sign-in'));

          await page.goto(entry);

          await followLink(page, authPath('sign-in/password'));

          await checkPage(
            authPath('sign-in/password'),
            'sign-in-password',
            [row(entry), row(authPath('forgot-password'))],
            submit,
          );

          await checkPasswordFocus(page, submit, links);

          await expect(page).toHaveURL(authPath('forgot-password'));

          await page.goto(authPath('sign-in/other'));

          // The sign-in chooser shows its retry state when the session API is unavailable.
          await checkPage(authPath('sign-in/other'), 'sign-in-other', []);

          await page.goto(authPath('sign-up/other'));

          await checkPage(authPath('sign-up/other'), 'sign-up-other', [row(authPath('sign-up/password')), row(signUp)]);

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

  await page.keyboard.press('Shift+Tab');

  await expect(links.nth(1)).toBeFocused();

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

    if (alignment === 'row') {
      await expect(link).toHaveClass(/\bworkspace-row\b/);

      expect(Math.abs(box.x - titleX)).toBeLessThanOrEqual(1);
    } else if (alignment === 'center') {
      const paragraph = link.locator('..');
      const paragraphBox = await visibleBox(paragraph);
      const contentBox = await textBounds(paragraph);

      expect(
        Math.abs(contentBox.left + contentBox.width / 2 - paragraphBox.x - paragraphBox.width / 2),
      ).toBeLessThanOrEqual(1);
    } else {
      const { left: linkX } = await textBounds(link);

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
