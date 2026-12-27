import type { Locator, Page } from '@playwright/test';

import { authSurface, expect, test } from './support/fixtures';

test.use({ serviceWorkers: 'block' });

for (const locale of ['en', 'es']) {
  test(
    `${locale}: authentication links keep their hierarchy and destinations`,
    { tag: ['@sign-in', '@sign-up', '@i18n'] },
    async ({ page }, testInfo) => {
      const surface = authSurface(testInfo);
      const vault = String(testInfo.project.metadata['vaultOrigin']);
      const authPath = (path: string) => `/${locale}/auth/${path}`;
      const authUrl = (path: string) => new URL(authPath(path), surface).href;
      const entry = new URL(`/${locale}/passkey/sign-in`, vault).href;

      // Reuse native client navigation so the visual matrix stays within the SSR request limit.
      await page.goto(authUrl('sign-up/password'));

      for (const theme of ['light', 'dark'] as const) {
        for (const width of [375, 1440]) {
          await page.setViewportSize({ width, height: 900 });

          await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });

          const checkPage = async (url: string, name: string) => {
            await expect(page).toHaveURL(url);

            await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

            await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

            await page.evaluate(() => document.fonts.ready);

            const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

            expect(fits).toBe(true);

            return () =>
              page.screenshot({
                path: testInfo.outputPath(`${locale}-${theme}-${width}-${name}.png`),
                fullPage: true,
              });
          };
          const footer = page.locator('section > footer').getByRole('link');

          await expect(page.locator('form').getByRole('link')).toHaveCount(0);

          for (const [path, next] of [
            ['sign-up/password', 'sign-up'],
            ['sign-up', 'sign-in'],
          ]) {
            const capture = await checkPage(authUrl(path), path.replace('/', '-'));

            await checkLinks(page, footer, [authPath(next)], true);

            await capture();

            await followLink(page, authPath(next));
          }

          // This gateway has no session API. Exercise the document redirect independently of the client guard.
          await page.reload();

          const captureEntry = await checkPage(entry, 'passkey-sign-in');
          const entryLinks = page.locator('app-passkey-entry').getByRole('link');
          const recoveryPath = new URL(`/${locale}/passkey/recovery`, vault).href;

          await checkLinks(page, entryLinks, [authUrl('sign-in/other'), recoveryPath, authUrl('sign-up')]);

          await captureEntry();

          await followLink(page, authUrl('sign-in/other'));

          const captureChooser = await checkPage(authUrl('sign-in/other'), 'sign-in-other');

          await captureChooser();

          await page.goBack();

          await expect(page).toHaveURL(entry);

          await followLink(page, recoveryPath);

          // Vault recovery only offers the Auth link once its recovery API is available.
          await page.goto(authUrl('recovery'));

          const captureRecovery = await checkPage(authUrl('recovery'), 'recovery');

          await checkLinks(page, footer, ['device-approval', 'forgot-password', 'sign-in'].map(authPath), true, 12);

          await captureRecovery();

          await followLink(page, authPath('forgot-password'));

          const captureForgot = await checkPage(authUrl('forgot-password'), 'forgot-password');

          await checkLinks(page, footer, [authPath('sign-in')], true);

          await captureForgot();

          await page.goto(authUrl('sign-in/password'));

          const capturePassword = await checkPage(authUrl('sign-in/password'), 'sign-in-password');

          await checkLinks(page, footer, ['forgot-password', 'sign-in'].map(authPath), true);

          await capturePassword();

          const password = page.locator('#account-password');
          const email = page.locator('#password-email');
          const recovery = footer.first();
          const submit = page.locator('button[type="submit"]');

          await email.fill('synthetic@example.test');

          await password.fill('synthetic test passphrase');

          await expect(page.locator('form').getByRole('link')).toHaveCount(0);

          await expect(recovery).toHaveAttribute('href', `/${locale}/auth/forgot-password`);

          const fieldBox = await password.boundingBox();
          const recoveryBox = await recovery.boundingBox();
          const submitBox = await submit.boundingBox();

          expect(submitBox!.y - (fieldBox!.y + fieldBox!.height)).toBeGreaterThanOrEqual(12);
          expect(recoveryBox!.y - (submitBox!.y + submitBox!.height)).toBeGreaterThanOrEqual(0);

          await password.focus();

          await page.keyboard.press('Tab');

          await page.keyboard.press('Tab');

          await expect(submit).toBeFocused();

          await page.keyboard.press('Tab');

          await expect(recovery).toBeFocused();

          const outlineWidth = await recovery.evaluate((element) =>
            Number.parseFloat(getComputedStyle(element).outlineWidth),
          );

          expect(outlineWidth).toBeGreaterThan(0);

          await expect(email).toHaveValue('synthetic@example.test');

          await expect(password).toHaveValue('synthetic test passphrase');

          await page.keyboard.press('Enter');

          await expect(page).toHaveURL(new URL(`/${locale}/auth/forgot-password`, surface).href);

          await followLink(page, authPath('sign-in'));

          await page.reload();

          await expect(page).toHaveURL(entry);

          await followLink(page, authUrl('sign-up'));

          await followLink(page, authPath('sign-up/password'));
        }
      }
    },
  );
}

async function checkLinks(
  page: Page,
  links: Locator,
  destinations: readonly string[],
  alignedFooter = false,
  minimumGap = 0,
): Promise<void> {
  await expect(links).toHaveCount(destinations.length);

  const titleX = await textLeft(page.getByRole('heading', { level: 1 }));
  let previousBottom: number | undefined;

  for (const [index, destination] of destinations.entries()) {
    const link = links.nth(index);

    await expect(link).toHaveAttribute('href', destination);

    await expect(link).toBeVisible();

    const box = await link.boundingBox();

    if (!box) {
      throw new Error('Authentication link is missing');
    }

    expect(box.height).toBeGreaterThanOrEqual(44);

    if (alignedFooter) {
      const linkX = await textLeft(link);

      expect(Math.abs(linkX - titleX)).toBeLessThanOrEqual(1);

      if (previousBottom !== undefined) {
        expect(box.y - previousBottom).toBeGreaterThanOrEqual(minimumGap);
      }
    }

    previousBottom = box.y + box.height;
  }
}

function textLeft(locator: Locator): Promise<number> {
  return locator.evaluate((element) => {
    const range = document.createRange();

    range.selectNodeContents(element);

    return range.getBoundingClientRect().left;
  });
}

async function followLink(page: Page, href: string): Promise<void> {
  const destination = new URL(href, page.url()).href;

  await page.locator(`section a[href="${href}"]`).click();

  await expect(page).toHaveURL(destination);
}
