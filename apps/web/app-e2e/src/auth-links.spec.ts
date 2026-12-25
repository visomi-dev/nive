import type { Page } from '@playwright/test';

import { authSurface, expect, test } from './support/fixtures';

test.use({ serviceWorkers: 'block' });

for (const locale of ['en', 'es']) {
  test(
    `${locale}: authentication links keep their hierarchy and destinations`,
    { tag: ['@sign-in', '@sign-up', '@i18n'] },
    async ({ page }, testInfo) => {
      // Reuse native client navigation so the visual matrix stays within the SSR request limit.
      await page.goto(`/${locale}/auth/sign-up/password`);

      const surface = authSurface(testInfo);

      for (const theme of ['light', 'dark'] as const) {
        for (const width of [375, 1440]) {
          await page.setViewportSize({ width, height: 900 });

          await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });

          const routes = [
            ['sign-up/password', ['sign-up']],
            ['sign-up', ['sign-in']],
            ['sign-in', ['sign-up', 'recovery']],
            ['recovery', ['device-approval', 'forgot-password', 'sign-in']],
            ['forgot-password', ['sign-in/password']],
            ['sign-in/password', ['sign-in']],
          ] as const;

          await expect(page.locator('form').getByRole('link')).toHaveCount(0);

          for (const [routeIndex, [path, destinations]] of routes.entries()) {
            await expect(page).toHaveURL(new URL(`/${locale}/auth/${path}`, surface).href);

            await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

            await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

            await page.evaluate(() => document.fonts.ready);

            await checkFooter(page, locale, destinations);

            await page.screenshot({
              path: testInfo.outputPath(`${locale}-${theme}-${width}-${path.replace('/', '-')}.png`),
              fullPage: true,
            });

            await followNextLink(page, locale, routes[routeIndex + 1]?.[0]);
          }

          const password = page.locator('#account-password');
          const email = page.locator('#password-email');
          const recovery = page.locator('form').getByRole('link');
          const submit = page.locator('button[type="submit"]');

          await email.fill('synthetic@example.test');

          await password.fill('synthetic test passphrase');

          await expect(recovery).toHaveCount(1);

          await expect(recovery).toHaveAttribute('href', `/${locale}/auth/forgot-password`);

          const fieldBox = await password.boundingBox();
          const recoveryBox = await recovery.boundingBox();
          const submitBox = await submit.boundingBox();

          expect(recoveryBox!.y - (fieldBox!.y + fieldBox!.height)).toBeGreaterThanOrEqual(0);
          expect(recoveryBox!.y - (fieldBox!.y + fieldBox!.height)).toBeLessThanOrEqual(24);
          expect(submitBox!.y - (recoveryBox!.y + recoveryBox!.height)).toBeGreaterThanOrEqual(12);

          await password.focus();

          await page.keyboard.press('Tab');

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

          for (const destination of ['sign-in/password', 'sign-in', 'sign-up', 'sign-up/password']) {
            await followNextLink(page, locale, destination);
          }
        }
      }
    },
  );
}

async function checkFooter(page: Page, locale: string, destinations: readonly string[]): Promise<void> {
  const footer = page.locator('section > footer');
  const links = footer.getByRole('link');

  await expect(links).toHaveCount(destinations.length);

  const titleX = await page.getByRole('heading', { level: 1 }).evaluate((element) => {
    const range = document.createRange();

    range.selectNodeContents(element);

    return range.getBoundingClientRect().left;
  });

  const boxes: { y: number; height: number }[] = [];

  for (let index = 0; index < destinations.length; index++) {
    const link = links.nth(index);

    await expect(link).toHaveAttribute('href', `/${locale}/auth/${destinations[index]}`);

    await expect(link).toBeVisible();

    const box = await link.boundingBox();

    if (!box) {
      throw new Error('Authentication footer link is missing');
    }

    expect(box.height).toBeGreaterThanOrEqual(44);
    const textX = await link.evaluate((element) => {
      const range = document.createRange();

      range.selectNodeContents(element);

      return range.getBoundingClientRect().left;
    });

    expect(Math.abs(textX - titleX)).toBeLessThanOrEqual(1);

    boxes.push(box);
  }

  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

  expect(fits).toBe(true);

  for (const [index, box] of boxes.slice(1).entries()) {
    expect(box.y - (boxes[index].y + boxes[index].height)).toBeGreaterThanOrEqual(12);
  }
}

async function followNextLink(page: Page, locale: string, nextPath: string | undefined): Promise<void> {
  if (!nextPath) {
    return;
  }

  const path = `/${locale}/auth/${nextPath}`;

  const destination = new URL(path, page.url()).href;

  await page.locator(`section a[href="${path}"]`).click();

  await expect(page).toHaveURL(destination);
}
