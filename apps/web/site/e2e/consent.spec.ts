import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';

import { browserConsentKey, browserPrivacyCopy } from '@visomi-stack/web-shared-observability';

const area = { tag: ['@site', '@consent', '@telemetry', '@i18n'] };
const desktop = { width: 1366, height: 900 };
const mobile = { width: 390, height: 844 };

const appearances = [
  { name: 'desktop-light-en', locale: 'en', colorScheme: 'light', viewport: desktop },
  { name: 'mobile-dark-es', locale: 'es', colorScheme: 'dark', viewport: mobile },
] as const;

const noticeCopy = {
  en: { accept: 'Yes, share', reject: 'No thanks', purposeLink: 'What data we use' },
  es: { accept: 'Sí, compartir', reject: 'No, gracias', purposeLink: 'Qué datos usamos' },
};

const acknowledgments = { en: 'Thanks for sharing.', es: 'Gracias' };

async function capture(page: Page, info: TestInfo, name: string) {
  await page.evaluate(() => document.fonts.ready);

  await page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' });
}

async function verifyPlacement(card: Locator, viewport: typeof desktop) {
  const position = viewport === desktop ? 'fixed' : 'static';

  await expect(card).toHaveCSS('position', position);

  if (viewport !== desktop) {
    return;
  }

  await expect(card).toBeInViewport({ ratio: 1 });

  const box = await card.boundingBox();

  expect(box?.x).toBe(16);
  expect(box?.y).toBeGreaterThan(desktop.height * 0.7);
  expect(box?.width).toBeLessThanOrEqual(320);
}

async function captureAfterScroll(page: Page, card: Locator, info: TestInfo, name: string, viewport: typeof mobile) {
  if (!(viewport === mobile)) {
    return;
  }

  await card.scrollIntoViewIfNeeded();

  await expect(card).toBeInViewport({ ratio: 1 });

  await capture(page, info, `${name}-card`);
}

test('places the localized consent card on website', area, async ({ page }, info) => {
  for (const appearance of appearances) {
    await page.setViewportSize(appearance.viewport);

    await page.emulateMedia({ colorScheme: appearance.colorScheme });

    await page.goto(`/${appearance.locale}/`);

    const main = page.getByRole('main');
    const copy = browserPrivacyCopy[appearance.locale];
    const card = page.getByRole('region', { name: copy.title });
    const left = card.getByRole('button', { name: noticeCopy[appearance.locale].reject, exact: true });
    const right = card.getByRole('button', { name: noticeCopy[appearance.locale].accept, exact: true });
    const purpose = card.getByRole('link', { name: noticeCopy[appearance.locale].purposeLink });
    const captureName = `website-${appearance.name}`;

    await expect(main.getByRole('heading', { level: 1 })).toBeVisible();

    await expect(card).toBeVisible();

    await expect(page.getByRole('dialog')).toHaveCount(0);

    await expect(card.locator(':focus')).toHaveCount(0);

    await expect(purpose).toHaveAttribute('href', `/${appearance.locale}/privacy/`);

    await verifyPlacement(card, appearance.viewport);

    await capture(page, info, captureName);

    await captureAfterScroll(page, card, info, captureName, appearance.viewport);

    const first = await left.boundingBox();
    const second = await right.boundingBox();

    const colors = await card.getByRole('button').evaluateAll((buttons) =>
      buttons.slice(0, 2).map((button) => {
        const style = getComputedStyle(button);

        return [style.backgroundColor, style.color, style.borderColor, style.fontSize];
      }),
    );

    expect(colors[0]).toEqual(colors[1]);
    expect(first?.width).toBeGreaterThan(0);
    expect(second).toMatchObject({ y: first?.y, width: first?.width, height: first?.height });
  }
});
test('lets desktop keyboard focus reach the page behind the card', area, async ({ page }) => {
  await page.setViewportSize(desktop);

  await page.goto('/en/');

  const copy = browserPrivacyCopy.en;
  const card = page.getByRole('region', { name: copy.title });
  const privacy = page.getByRole('contentinfo').getByRole('link', { name: copy.privacy, exact: true });

  await expect(card).toHaveCSS('position', 'fixed');

  await page.keyboard.press('Tab');

  await privacy.focus();

  await expect(privacy).toBeFocused();

  await expect(privacy).toBeInViewport({ ratio: 1 });

  await expect(card).toHaveCSS('opacity', '0');

  await card.getByRole('button', { name: copy.reject, exact: true }).focus();

  await expect(card).toHaveCSS('opacity', '1');
});

for (const appearance of appearances) {
  test(`confirms a fresh share for ten seconds on website ${appearance.name}`, area, async ({ page }, info) => {
    await page.setViewportSize(appearance.viewport);

    await page.emulateMedia({ colorScheme: appearance.colorScheme, reducedMotion: 'reduce' });

    await page.clock.install();

    await page.goto(`/${appearance.locale}/`);

    const copy = browserPrivacyCopy[appearance.locale];
    const acknowledgment = acknowledgments[appearance.locale];
    const choice = page.getByRole('region', { name: copy.title });
    const share = choice.getByRole('button', { name: noticeCopy[appearance.locale].accept, exact: true });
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

    await verifyPlacement(confirmation, appearance.viewport);

    const name = `consent-confirmation-website-${appearance.name}`;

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

    await page.getByRole('contentinfo').getByRole('link', { name: copy.privacy, exact: true }).click();

    await expect(page).toHaveURL(`/${appearance.locale}/privacy/`);

    await expect(choice.getByText(copy.on)).toBeVisible();

    await choice.getByRole('button', { name: copy.reject, exact: true }).click();

    await expect(choice.getByText(copy.off)).toBeVisible();

    await expect(confirmation).toBeHidden();
  });
}

const marker = 'SYNTHETIC_PRIVATE_CONSENT_CONTENT';

function controls(page: Page, locale: 'en' | 'es' = 'en', settings = false) {
  const copy = browserPrivacyCopy[locale];
  const buttons = settings ? copy : noticeCopy[locale];
  const notice = page.getByRole('region', { name: copy.title });

  return {
    copy,
    notice,
    purposeLink: noticeCopy[locale].purposeLink,
    confirmation: page.locator('[data-consent-confirmation]'),
    opener: page.getByRole('button', { name: copy.pending }),
    dialog: page.getByRole('dialog', { name: copy.reportsTitle }),
    accept: notice.getByRole('button', { name: buttons.accept, exact: true }),
    reject: notice.getByRole('button', { name: buttons.reject, exact: true }),
  };
}

function diagnosticRequests(page: Page) {
  const paths: string[] = [];

  page.on('request', (request) => {
    const { pathname } = new URL(request.url());

    if (/^\/telemetry\/(config|errors|performance|activity)$/.test(pathname)) {
      paths.push(pathname);
    }
  });

  return paths;
}

function throwError(page: Page, kind: 'RangeError' | 'TypeError' | 'SyntaxError') {
  return page.evaluate(
    ({ errorKind, errorMarker }) => {
      setTimeout(() => {
        throw new window[errorKind](errorMarker);
      });
    },
    { errorKind: kind, errorMarker: marker },
  );
}

const report = (page: Page) =>
  page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/telemetry/errors' && response.request().method() === 'POST',
  );

test('keeps the public card non-modal and separates manual reports from automatic consent', area, async ({ page }) => {
  const paths = diagnosticRequests(page);
  const policy = controls(page);

  await page.goto('/en/');

  await expect(policy.notice).toBeVisible();

  await expect(page.getByRole('dialog')).toHaveCount(0);

  await policy.reject.focus();

  await page.keyboard.press('Tab');

  await expect(policy.accept).toBeFocused();

  await page.keyboard.press('Tab');

  await expect(policy.notice.getByRole('link', { name: policy.purposeLink })).toBeFocused();

  await page.keyboard.press('Enter');

  await expect(page).toHaveURL('/en/privacy/');

  await expect(page.getByRole('heading', { name: policy.copy.manualHeading })).toBeVisible();

  expect(paths).toEqual([]);

  await page.goto('/en/');

  await page.evaluate(() => Promise.reject(new Error('Synthetic handled error')).catch(() => undefined));

  const rejected = await page.request.get('/api/synthetic-consent-404');

  expect(rejected.status()).toBe(404);

  await expect(policy.opener).toHaveCount(0);

  await throwError(page, 'TypeError');

  await throwError(page, 'RangeError');

  await policy.opener.press('Enter');

  const previews = policy.dialog.getByRole('listitem');

  await expect(previews).toHaveCount(2);

  await expect(policy.dialog).not.toContainText(marker);

  expect(paths).toEqual([]);
  const manual = report(page);

  await previews.filter({ hasText: 'RangeError' }).getByRole('button', { name: policy.copy.send }).click();

  const sent = await manual;
  const headers = await sent.request().allHeaders();
  const choice = await page.evaluate((key) => localStorage.getItem(key), browserConsentKey);

  expect(sent.status()).toBe(202);
  expect(headers['origin']).toBe(new URL(sent.url()).origin);
  expect(headers).not.toHaveProperty('cookie');
  expect(headers).not.toHaveProperty('referer');
  expect(sent.request().postDataJSON()).toEqual({
    application: 'web-site',
    code: 'unhandled_exception',
    kind: 'RangeError',
    screen: 'home',
  });
  expect(choice).toBeNull();

  await expect(policy.dialog.getByText(policy.copy.sent)).toBeVisible();

  await previews.getByRole('button', { name: policy.copy.discard }).click();

  await expect(previews).toHaveCount(0);
});

test('web-site measures only a new opted-in document and stops after revocation', area, async ({ page }) => {
  const paths = diagnosticRequests(page);
  const policy = controls(page);

  await page.goto('/en/');

  await policy.reject.click();

  await expect(policy.notice.getByText(policy.copy.off)).toBeVisible();

  await throwError(page, 'RangeError');

  await expect(policy.opener).toBeVisible();

  expect(paths).toEqual([]);

  await policy.accept.click();

  await expect(policy.confirmation.getByText(policy.copy.thanks)).toBeVisible();

  await expect(policy.opener).toHaveCount(0);

  const automatic = report(page);

  await throwError(page, 'TypeError');

  const error = await automatic;

  expect(error.status()).toBe(202);
  expect(paths).toEqual(['/telemetry/config', '/telemetry/errors']);

  const performance = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/telemetry/performance' &&
      response
        .request()
        .postDataJSON()
        .measurements.some(({ name }: { name: string }) => name === 'load'),
  );

  await page.goto(`/en/?synthetic=${marker}#${marker}`);

  const measured = await performance;

  expect(measured.status()).toBe(202);
  expect(measured.request().postDataJSON()).toMatchObject({
    application: 'web-site',
    screen: 'home',
    measurements: expect.arrayContaining([{ name: 'load', value: expect.any(Number) }]),
  });
  const settings = await page.context().newPage();

  await settings.goto('/en/privacy/');

  await controls(settings, 'en', true).reject.click();

  await expect(controls(settings, 'en', true).notice.getByText(policy.copy.off)).toBeVisible();

  const revoked = paths.length;

  await throwError(page, 'SyntaxError');

  await expect(policy.opener).toBeVisible();

  await page.reload();

  await throwError(page, 'SyntaxError');

  await expect(policy.opener).toBeVisible();

  expect(paths).toHaveLength(revoked);
});

for (const signal of ['globalPrivacyControl', 'doNotTrack'] as const) {
  test(`honors ${signal} over a saved choice on the public site`, area, async ({ page }) => {
    await page.addInitScript(
      ({ key, name }) => {
        localStorage.setItem(key, 'accept:0-0-0-1');
        Object.defineProperty(navigator, name, { configurable: true, value: name === 'doNotTrack' ? '1' : true });
      },
      { key: browserConsentKey, name: signal },
    );

    const paths = diagnosticRequests(page);
    const policy = controls(page, 'es', true);

    await page.goto('/es/privacy/');

    await expect(policy.accept).toBeDisabled();

    await expect(policy.notice.getByText(policy.copy.blocked)).toBeVisible();

    await throwError(page, 'TypeError');

    await policy.opener.click();

    await expect(policy.dialog.getByRole('button', { name: policy.copy.send })).toBeVisible();

    expect(paths).toEqual([]);
  });
}

test('shares and revokes public consent across already-open tabs', area, async ({ page, context }) => {
  const other = await context.newPage();
  const policy = controls(page, 'en', true);
  const peer = controls(other, 'es', true);
  const paths = diagnosticRequests(page);
  const peerPaths = diagnosticRequests(other);

  await Promise.all([page.goto('/en/privacy/'), other.goto('/es/privacy/')]);

  await throwError(page, 'TypeError');

  await throwError(other, 'RangeError');

  await expect(policy.opener).toBeVisible();

  await expect(peer.opener).toBeVisible();

  expect(paths).toEqual([]);
  expect(peerPaths).toEqual([]);

  await policy.accept.click();

  await expect(peer.notice.getByText(peer.copy.on)).toBeVisible();

  await expect(peer.opener).toHaveCount(0);

  await expect(policy.opener).toHaveCount(0);

  const outgoing = report(other);

  await throwError(other, 'RangeError');

  const automatic = await outgoing;

  expect(automatic.status()).toBe(202);
  expect(automatic.request().postDataJSON()).toMatchObject({ application: 'web-site', kind: 'RangeError' });

  await peer.reject.click();

  await expect(policy.notice.getByText(policy.copy.off)).toBeVisible();

  const before = [paths.length, peerPaths.length];

  await throwError(page, 'SyntaxError');

  await throwError(other, 'SyntaxError');

  await expect(policy.opener).toBeVisible();

  await expect(peer.opener).toBeVisible();

  expect([paths.length, peerPaths.length]).toEqual(before);

  await peer.accept.click();

  await expect(policy.notice.getByText(policy.copy.on)).toBeVisible();

  await expect(policy.opener).toHaveCount(0);

  expect([paths.length, peerPaths.length]).toEqual(before);

  const next = report(page);

  await throwError(page, 'TypeError');

  const reenabled = await next;

  expect(reenabled.status()).toBe(202);
  expect(reenabled.request().postDataJSON()).toMatchObject({ application: 'web-site', kind: 'TypeError' });
});

test('keeps a public rejection across keyboard navigation and reload', area, async ({ page }) => {
  await page.setViewportSize(mobile);

  await page.emulateMedia({ colorScheme: 'dark' });

  await page.goto('/es/');

  const policy = controls(page, 'es');

  await policy.reject.focus();

  await page.keyboard.press('Enter');

  await expect(policy.notice.getByRole('status')).toHaveText(policy.copy.off);

  await page.keyboard.press('Tab');

  await expect(policy.accept).toBeFocused();

  await page.keyboard.press('Tab');

  await expect(policy.notice.getByRole('link', { name: policy.purposeLink })).toBeFocused();

  await page.keyboard.press('Enter');

  await expect(page).toHaveURL('/es/privacy/');

  await expect(policy.notice.getByText(policy.copy.off)).toBeVisible();

  await page.goto('/es/');

  await page.reload();

  const saved = await page.evaluate((key) => localStorage.getItem(key), browserConsentKey);

  expect(saved).toBe('reject');

  await expect(policy.notice).toBeHidden();
});
