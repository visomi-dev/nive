import type { Locator, Page, TestInfo } from '@playwright/test';

import { expect, signup, test } from './support/fixtures';

import { browserConsentKey, browserPrivacyCopy } from '@visomi-stack/web-shared-observability';

const area = { tag: ['@consent', '@i18n'] };

const desktop = { width: 1366, height: 900 };
const mobile = { width: 390, height: 844 };

const surfaces = [
  { name: 'website', path: (locale: string) => `/${locale}/` },
  { name: 'app', path: (locale: string) => `/app/${locale}/welcome`, prepare: signup },
  { name: 'sign-in', path: (locale: string) => `/app/${locale}/auth/sign-in/password` },
];

const appearances = [
  { name: 'desktop-light-en', locale: 'en', colorScheme: 'light', viewport: desktop },
  { name: 'mobile-dark-es', locale: 'es', colorScheme: 'dark', viewport: mobile },
] as const;

const acknowledgments = { en: 'Thanks for sharing.', es: 'Gracias' };

async function capture(page: Page, info: TestInfo, name: string) {
  if (!(info.project.name === 'auth-chromium')) {
    return;
  }

  await page.evaluate(() => document.fonts.ready);

  await page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' });
}

async function verifyPlacement(page: Page, card: Locator, viewport: typeof desktop, inWorkspace: boolean) {
  const pinned = viewport === desktop && !inWorkspace;

  await expect(card).toHaveCSS('position', pinned ? 'fixed' : 'static');

  if (pinned) {
    await expect(card).toBeInViewport({ ratio: 1 });

    const box = await card.boundingBox();

    expect(box?.x).toBe(16);
    expect(box?.y).toBeGreaterThan(desktop.height * 0.7);
    expect(box?.width).toBeLessThanOrEqual(320);
  }

  if (inWorkspace) {
    await verifyWorkspaceClearance(page, card, viewport === desktop);
  }
}

async function captureAfterScroll(page: Page, card: Locator, info: TestInfo, name: string, viewport: typeof mobile) {
  if (!(viewport === mobile)) {
    return;
  }

  await card.scrollIntoViewIfNeeded();

  await expect(card).toBeInViewport({ ratio: 1 });

  await capture(page, info, `${name}-card`);
}

async function verifyWorkspaceClearance(page: Page, card: Locator, desktopViewport: boolean) {
  const main = page.getByRole('main');

  await expect(main.locator(card)).toBeVisible();

  await card.scrollIntoViewIfNeeded();

  await expect(card).toBeInViewport({ ratio: 1 });

  const box = await card.boundingBox();
  const column = await main.locator('[data-slot="page-content"]').evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const { paddingLeft, paddingRight } = getComputedStyle(element);

    return { left: bounds.left + parseFloat(paddingLeft), right: bounds.right - parseFloat(paddingRight) };
  });

  expect(Math.abs(box!.x - column.left)).toBeLessThan(1);

  if (desktopViewport) {
    const sidebar = page.locator('app-sidebar');
    const account = sidebar.getByRole('button', { name: 'Account menu', exact: true });

    expect(box!.width).toBeLessThanOrEqual(320);

    await expect(sidebar).toBeVisible();

    await expect(account).toBeVisible();

    const sidebarBox = await sidebar.boundingBox();
    const accountBox = await account.boundingBox();

    expect(box!.x).toBeGreaterThanOrEqual(sidebarBox!.x + sidebarBox!.width);
    expect(box!.x).toBeGreaterThanOrEqual(accountBox!.x + accountBox!.width);
  } else {
    const navigation = page.locator('nav[appUI="navbar"]');
    const hasHorizontalOverflow = await main.evaluate((element) => element.scrollWidth > element.clientWidth);

    expect(Math.abs(box!.x + box!.width - column.right)).toBeLessThan(1);
    expect(hasHorizontalOverflow).toBe(false);

    await expect(navigation).toBeVisible();

    const navigationBox = await navigation.boundingBox();

    expect(box!.y + box!.height).toBeLessThanOrEqual(navigationBox!.y);
  }
}

for (const surface of surfaces) {
  test(`places the localized consent card on ${surface.name}`, area, async ({ page }, info) => {
    await surface.prepare?.(page);

    for (const appearance of appearances) {
      await page.setViewportSize(appearance.viewport);

      await page.emulateMedia({ colorScheme: appearance.colorScheme });

      await page.goto(surface.path(appearance.locale));

      const main = page.getByRole('main');
      const copy = browserPrivacyCopy[appearance.locale];
      const card = page.getByRole('region', { name: copy.title });
      const left = card.getByRole('button', { name: copy.reject, exact: true });
      const right = card.getByRole('button', { name: copy.accept, exact: true });
      const purpose = card.getByRole('link', { name: copy.purposeLink });
      const captureName = `${surface.name}-${appearance.name}`;

      await expect(main.getByRole('heading', { level: 1 })).toBeVisible();

      await expect(card).toBeVisible();

      await expect(page.getByRole('dialog')).toHaveCount(0);

      await expect(card.locator(':focus')).toHaveCount(0);

      await expect(purpose).toHaveAttribute('href', `/${appearance.locale}/privacy/`);

      await verifyPlacement(page, card, appearance.viewport, surface.name === 'app');

      await capture(page, info, captureName);

      await captureAfterScroll(page, card, info, captureName, appearance.viewport);

      const first = await left.boundingBox();
      const second = await right.boundingBox();

      expect(first?.width).toBeGreaterThan(0);
      expect(second).toMatchObject({ y: first?.y, width: first?.width, height: first?.height });
    }
  });
}

test('closes workspace rejection feedback with the keyboard and keeps the choice', area, async ({ page }) => {
  await signup(page);

  await page.setViewportSize({ ...mobile, width: 375 });

  await page.emulateMedia({ colorScheme: 'dark' });

  await page.goto('/app/es/welcome');

  await expect(page.getByRole('heading', { name: '¿Qué quieres lograr?', exact: true })).toBeFocused();

  const copy = browserPrivacyCopy.es;
  const main = page.getByRole('main');
  const card = page.getByRole('region', { name: copy.title });
  const reject = card.getByRole('button', { name: copy.reject, exact: true });
  const close = card.getByRole('button', { name: copy.close, exact: true });
  const storedChoice = () => page.evaluate((key) => localStorage.getItem(key), browserConsentKey);

  await expect(reject).toBeVisible();

  await expect(close).toBeHidden();

  await main.focus();

  await page.keyboard.press('Tab');

  await expect(reject).toBeFocused();

  await page.keyboard.press('Enter');

  await expect(card.getByRole('status')).toHaveText(copy.off);

  const beforeClose = await storedChoice();

  expect(beforeClose).toBe('reject');

  await verifyWorkspaceClearance(page, card, false);

  await page.keyboard.press('Tab');

  await expect(card.getByRole('button', { name: copy.accept, exact: true })).toBeFocused();

  await page.keyboard.press('Tab');

  await expect(card.getByRole('link', { name: copy.purposeLink })).toBeFocused();

  await page.keyboard.press('Tab');

  await expect(close).toBeFocused();

  await page.keyboard.press('Enter');

  await expect(card).toBeHidden();

  const afterClose = await storedChoice();

  expect(afterClose).toBe(beforeClose);

  await page.reload();

  await expect(main.getByRole('heading', { level: 1 })).toBeVisible();

  await expect(card).toBeHidden();
});

test(
  'keeps narrow sign-in controls usable and provides a place for the card below the form',
  area,
  async ({ page }, info) => {
    await page.setViewportSize({ width: 280, height: 520 });

    await page.emulateMedia({ colorScheme: 'dark' });

    await page.goto('/app/es/auth/sign-in/password');

    const copy = browserPrivacyCopy.es;
    const card = page.getByRole('region', { name: copy.title });
    const email = page.locator('#password-email');
    const password = page.locator('#account-password');
    const submit = page.locator('form button[type="submit"]');

    await expect(card).toHaveCSS('position', 'static');

    await email.focus();

    await page.keyboard.press('Tab');

    await expect(password).toBeFocused();

    // Emulate a shorter visible area while keeping focus in the form.
    await page.setViewportSize({ width: 280, height: 360 });

    await expect(password).toBeFocused();

    await password.scrollIntoViewIfNeeded();

    await expect(password).toBeInViewport({ ratio: 1 });

    await expect(card).not.toBeInViewport();

    await capture(page, info, 'sign-in-narrow-dark-es-focus');

    await submit.scrollIntoViewIfNeeded();

    await expect(submit).toBeInViewport({ ratio: 1 });

    await expect(card).toHaveCSS('position', 'static');

    const left = card.getByRole('button', { name: copy.reject, exact: true });
    const right = card.getByRole('button', { name: copy.accept, exact: true });

    await left.focus();

    await page.keyboard.press('Tab');

    await expect(right).toBeFocused();

    const [first, second] = await card
      .getByRole('button')
      .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().toJSON()));

    expect(first.height).toBe(second.height);
    expect(first.width).toBe(second.width);
    expect(first.bottom).toBeLessThan(second.top);
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);

    expect(scrollWidth).toBeLessThanOrEqual(280);

    await page.keyboard.press('Tab');

    await expect(card.getByRole('link', { name: copy.purposeLink })).toBeFocused();

    await page.keyboard.press('Tab');

    await expect(page.getByRole('contentinfo').getByRole('link', { name: copy.privacy })).toBeFocused();
  },
);

test('lets desktop keyboard focus reach the page behind the card', area, async ({ page }) => {
  await page.setViewportSize(desktop);

  await page.goto('/en/');

  const copy = browserPrivacyCopy.en;
  const card = page.getByRole('region', { name: copy.title });
  const privacy = page.getByRole('contentinfo').getByRole('link', { name: copy.privacyPolicy, exact: true });

  await expect(card).toHaveCSS('position', 'fixed');

  await page.keyboard.press('Tab');

  await privacy.focus();

  await expect(privacy).toBeFocused();

  await expect(privacy).toBeInViewport({ ratio: 1 });

  await expect(card).toHaveCSS('opacity', '0');

  await card.getByRole('button', { name: copy.reject, exact: true }).focus();

  await expect(card).toHaveCSS('opacity', '1');
});

async function openPrivacySettings(page: Page, locale: 'en' | 'es', drawer: boolean) {
  if (drawer) {
    await page
      .locator('nav[appUI="navbar"]')
      .getByRole('button', { name: locale === 'en' ? 'Menu' : 'Menú', exact: true })
      .click();
  }

  await page.getByRole('link', { name: browserPrivacyCopy[locale].privacyPolicy, exact: true }).click();
}

for (const surface of surfaces.slice(0, 2)) {
  for (const appearance of appearances) {
    test(
      `confirms a fresh share for ten seconds on ${surface.name} ${appearance.name}`,
      area,
      async ({ page }, info) => {
        await surface.prepare?.(page);

        await page.setViewportSize(appearance.viewport);

        await page.emulateMedia({ colorScheme: appearance.colorScheme, reducedMotion: 'reduce' });

        await page.clock.install();

        await page.goto(surface.path(appearance.locale));

        const copy = browserPrivacyCopy[appearance.locale];
        const acknowledgment = acknowledgments[appearance.locale];
        const choice = page.getByRole('region', { name: copy.title });
        const share = choice.getByRole('button', { name: copy.accept, exact: true });
        const confirmation = page.locator('[data-consent-confirmation]');
        const seconds = confirmation.locator('[data-consent-seconds]');
        const announcement = page.locator('[data-consent-announcement]');

        await expect(share).toBeEnabled();

        await announcement.evaluate((element: HTMLElement) => {
          let updates = 0;
          const observer = new MutationObserver(() => {
            if (element.textContent?.trim()) {
              element.dataset['announcements'] = String(++updates);
            }
          });

          observer.observe(element, { childList: true, characterData: true, subtree: true });
        });

        await page.evaluate(() => document.fonts.ready);

        const now = await page.evaluate(() => Date.now());

        await page.clock.pauseAt(new Date(now + 1_000));

        await share.press('Enter');

        await page.clock.runFor(32);

        await expect(choice).toBeHidden();

        await expect(confirmation.getByText(acknowledgment, { exact: true })).toBeVisible();

        await expect(confirmation.locator('button, a')).toHaveCount(0);

        await expect(announcement).toHaveText(acknowledgment);

        await expect(seconds).toHaveText('10 s');

        await expect(confirmation.locator('progress')).toHaveJSProperty('value', 10);

        await expect(page.getByRole('progressbar')).toHaveCount(0);

        await expect(confirmation.locator(':focus')).toHaveCount(0);

        await verifyPlacement(page, confirmation, appearance.viewport, surface.name === 'app');

        const name = `consent-confirmation-${surface.name}-${appearance.name}`;

        await confirmation.scrollIntoViewIfNeeded();

        await capture(page, info, name);

        await page.clock.runFor(5_000);

        await expect(seconds).toHaveText('5 s');

        await expect(confirmation.locator('progress')).toHaveJSProperty('value', 5);

        await expect(announcement).toHaveText(acknowledgment);

        await expect(announcement).toHaveAttribute('data-announcements', '1');

        await page.clock.runFor(4_967);

        await expect(confirmation).toBeVisible();

        await expect(seconds).toHaveText('1 s');

        await page.clock.runFor(33);

        await expect(confirmation).toBeHidden();

        await expect(announcement).toBeEmpty();

        await expect(choice).toBeHidden();

        await page.clock.resume();

        await page.reload();

        await expect(confirmation).toBeHidden();

        await expect(choice).toBeHidden();

        await openPrivacySettings(page, appearance.locale, surface.name === 'app' && appearance.viewport === mobile);

        await expect(page).toHaveURL(`/${appearance.locale}/privacy/`);

        await expect(choice.getByText(copy.on)).toBeVisible();

        await choice.getByRole('button', { name: copy.reject, exact: true }).click();

        await expect(choice.getByText(copy.off)).toBeVisible();

        await expect(confirmation).toBeHidden();
      },
    );
  }
}

test('dismisses the confirmation immediately on navigation within the Angular auth layout', area, async ({ page }) => {
  const copy = browserPrivacyCopy.en;
  const confirmation = page.locator('[data-consent-confirmation]');

  await page.goto('/app/en/auth/sign-in');

  await page.getByRole('region', { name: copy.title }).getByRole('button', { name: copy.accept, exact: true }).click();

  await expect(confirmation.getByText(copy.thanks)).toBeVisible();

  await page.getByRole('link', { name: 'Sign in with a password', exact: true }).click();

  await expect(page).toHaveURL('/app/en/auth/sign-in/password');

  await expect(confirmation).toBeHidden();

  await page.goBack();

  await expect(page).toHaveURL('/app/en/auth/sign-in');

  await expect(confirmation).toBeHidden();

  await expect(page.getByRole('region', { name: copy.title })).toBeHidden();
});
