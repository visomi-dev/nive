import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { expect, test } from '@playwright/test';

import { selectTheme } from './support/theme';

for (const locale of ['en', 'es']) {
  test(`the ${locale} catalog renders all recipes through Express SSR`, { tag: '@site' }, async ({ page, request }) => {
    const response = await request.get(`/${locale}/ui/`);
    const html = await response.text();

    expect(response.status()).toBe(200);
    expect(html).toContain(`<html lang="${locale}"`);
    expect(html.match(/data-component=/g)).toHaveLength(38);
    expect(html).toContain('aria-describedby="input-email-help input-email-error"');
    expect(html).not.toContain('astro-island');
    expect(html).not.toContain('ng-version');
    expect(response.headers()['content-security-policy']).not.toContain('unsafe-inline');
    const errors: string[] = [];
    let scriptBytes = 0;
    const scripts: Promise<void>[] = [];

    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') {
        errors.push(message.text());
      }
    });
    page.on('response', (resource) => {
      if (resource.request().resourceType() === 'script') {
        scripts.push(
          resource.body().then((body) => {
            scriptBytes += body.length;
          }),
        );
      }
    });

    await page.goto(`/${locale}/ui/`);

    await expect(page.locator('[data-component]')).toHaveCount(38);

    await expect(page.locator('[data-ui-dialog-open]')).toBeEnabled();

    await Promise.all(scripts);

    expect(scripts).toHaveLength(3);
    expect(scriptBytes).toBeLessThan(9216);
    expect(errors).toEqual([]);
  });
}

test('native fields and disclosures work without JavaScript', { tag: '@site' }, async ({ browser }, info) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: info.project.use.baseURL });

  try {
    const page = await context.newPage();

    await page.goto('/en/ui/');

    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    await page.locator('#checkbox').getByRole('checkbox', { name: 'Receive example updates' }).uncheck();

    await expect(
      page.locator('#checkbox').getByRole('checkbox', { name: 'Receive example updates' }),
    ).not.toBeChecked();

    await page.locator('#radio').getByRole('radio', { name: 'Shared', exact: true }).check();

    await expect(page.locator('#radio').getByRole('radio', { name: 'Personal', exact: true })).not.toBeChecked();

    await page.getByRole('switch').uncheck();

    await expect(page.getByRole('switch')).not.toBeChecked();

    await page.getByLabel('Region', { exact: true }).selectOption('eu');

    await expect(page.getByLabel('Region', { exact: true })).toHaveValue('eu');

    await page.getByText('What is shared between applications?', { exact: true }).click();

    await expect(page.locator('#disclosure [data-preview] details')).toHaveAttribute('open', '');

    await expect(page.locator('[data-ui-dialog-open]')).toBeDisabled();
  } finally {
    await context.close();
  }
});

test('generated CSS styles native groups, selected cards and switch states', { tag: '@site' }, async ({ page }) => {
  await page.goto('/en/ui/');

  await expect(page.locator('#amount-example')).toHaveCSS('padding-left', '36px');

  await expect(page.locator('#amount-example')).toHaveCSS('padding-right', '48px');

  const selectedCard = page.locator('#radio-card [data-preview] label').first();
  const initialBorder = await selectedCard.evaluate((element) => getComputedStyle(element).borderColor);

  await page.locator('#radio-card').getByRole('radio').last().check();

  const unselectedBorder = await selectedCard.evaluate((element) => getComputedStyle(element).borderColor);

  expect(initialBorder).not.toBe(unselectedBorder);
  const toggle = page.getByRole('switch');
  const checkedTrack = await toggle.evaluate((element) => getComputedStyle(element).backgroundColor);

  await toggle.uncheck();

  const uncheckedTrack = await toggle.evaluate((element) => getComputedStyle(element).backgroundColor);

  expect(checkedTrack).not.toBe(uncheckedTrack);

  await page.emulateMedia({ forcedColors: 'active' });

  await expect(toggle).toHaveCSS('appearance', 'auto');

  const thumbDisplay = await toggle.evaluate((element) => getComputedStyle(element, '::before').display);

  expect(thumbDisplay).toBe('none');
});

test('dialog uses native modal focus, Escape and form closing', { tag: '@site' }, async ({ page }) => {
  await page.goto('/en/ui/');

  const trigger = page.getByRole('button', { name: 'Open example dialog' });
  const dialog = page.getByRole('dialog', { name: 'Review the example' });
  const close = dialog.getByRole('button', { name: 'Close dialog' });

  await expect(dialog).not.toBeVisible();

  await trigger.click();

  await expect(dialog).toBeVisible();

  await expect(close).toBeFocused();

  // A modal must reject focus attempts on background controls.
  await trigger.evaluate((element) => element.focus());

  await expect(close).toBeFocused();

  await page.keyboard.press('Escape');

  await expect(dialog).not.toBeVisible();

  await expect(trigger).toBeFocused();

  await trigger.click();

  await close.click();

  await expect(dialog).not.toBeVisible();

  await expect(trigger).toBeFocused();
});

test('local validation associates errors without sending data', { tag: '@site' }, async ({ page }) => {
  await page.goto('/en/ui/');

  const input = page.locator('#input-email');
  const error = page.locator('#input-email-error');

  await input.fill('invalid-example');

  await page.getByRole('button', { name: 'Check example fields' }).click();

  await expect(input).toHaveAttribute('aria-invalid', 'true');

  await expect(input).toBeFocused();

  await expect(error).not.toBeVisible();

  await page.locator('#input h3').click();

  await expect(error).toBeVisible();

  await expect(page.locator('[data-ui-validation-status]')).toHaveText(
    'Check the highlighted field and correct the value.',
  );

  await input.fill('demo@example.test');

  await page.getByRole('button', { name: 'Check example fields' }).click();

  await expect(error).not.toBeVisible();

  await expect(input).toHaveAttribute('aria-invalid', 'false');

  await expect(page.locator('[data-ui-validation-status]')).toHaveText('The example fields are valid.');

  await expect(page).toHaveURL(/\/en\/ui\/$/);
});

for (const width of [320, 360, 1280]) {
  for (const theme of ['light', 'dark']) {
    test(`catalog layout at ${width}px in ${theme}`, { tag: '@site' }, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 850 });

      await page.emulateMedia({ reducedMotion: 'no-preference' });

      await page.goto('/es/ui/');

      await selectTheme(page, theme);

      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? 'dark' : '');

      await page.evaluate(() => document.fonts.ready);

      const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

      expect(fits).toBe(true);

      await expect(page.locator('#loader [aria-hidden]')).toHaveCSS('mask-image', /nive-loader-smil/);

      const examples = page.locator('[data-busy-examples] button');

      await expect(examples).toHaveCount(4);

      const busyButtons = await examples.all();

      for (const button of busyButtons) {
        const indicator = await button.evaluate((element) => {
          const range = document.createRange();

          range.selectNodeContents(element);
          const measure = () => {
            const bounds = element.getBoundingClientRect();

            return {
              button: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, right: bounds.right },
              label: Array.from(range.getClientRects(), ({ left, top, right, bottom }) => ({
                left,
                top,
                right,
                bottom,
              })),
            };
          };
          const busy = measure();
          const style = getComputedStyle(element, '::after');
          const buttonStyle = getComputedStyle(element);
          const inset = parseFloat(style.insetInlineEnd);
          const end = busy.button.right - parseFloat(buttonStyle.borderInlineEndWidth) - inset;
          const labelEnd = Math.max(...busy.label.map((rect) => rect.right));
          const result = {
            mask: style.maskImage,
            ink: style.backgroundColor,
            color: buttonStyle.color,
            inset,
            minInset: element.classList.contains('w-full') ? 16 : 8,
            gap: end - parseFloat(style.width) - labelEnd,
          };

          element.setAttribute('aria-busy', 'false');
          const idle = measure();
          const hidden = getComputedStyle(element, '::after').visibility;

          element.setAttribute('aria-busy', 'true');

          return { ...result, idle, busy, hidden };
        });

        expect(indicator.mask).toContain('nive-loader-smil');
        expect(indicator.ink).toBe(indicator.color);
        expect(indicator.inset).toBe(indicator.minInset);
        expect(indicator.gap).toBeGreaterThan(0);
        expect(indicator.idle).toEqual(indicator.busy);
        expect(indicator.hidden).toBe('hidden');
      }

      await page.locator('[data-busy-examples]').screenshot({ path: info.outputPath('busy-buttons.png') });

      await page.emulateMedia({ reducedMotion: 'reduce' });

      const loader = page.locator('#loader [aria-hidden]');

      // Vite may emit the byte-identical isotype and still mask under the same asset URL.
      await expect(loader).toHaveCSS('mask-image', /\/(?:nive-loader-still|isotype)\.[^/]+\.svg/);

      const stillMask = await loader.evaluate((element) => getComputedStyle(element).maskImage);
      const stillUrl = /^url\("([^"]+)"\)$/.exec(stillMask)![1];
      const stillResponse = await page.request.get(stillUrl);
      const stillBytes = await stillResponse.body();
      const stillArtwork = await readFile(resolve(__dirname, '../../../../assets/brand/nive-loader-still.svg'));

      expect(stillResponse.ok()).toBe(true);
      expect(stillBytes).toEqual(stillArtwork);

      for (const button of busyButtons) {
        const mask = await button.evaluate((element) => getComputedStyle(element, '::after').maskImage);

        expect(mask).toBe(stillMask);
      }

      const ordinaryButton = page.locator('#button [data-preview] button').first();
      const missing = await ordinaryButton.evaluate((element) => getComputedStyle(element, '::after').content);

      expect(missing).toBe('none');

      await page.screenshot({ path: info.outputPath('catalog.png'), animations: 'disabled' });

      await page.locator('#input').scrollIntoViewIfNeeded();

      await expect(page.locator('#input-email')).toHaveCSS('min-height', '44px');

      await page.screenshot({ path: info.outputPath('inputs.png'), animations: 'disabled' });

      await page.locator('#button').getByText('Ver uso', { exact: true }).click();

      const expandedFits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

      expect(expandedFits).toBe(true);
    });
  }
}

for (const theme of ['light', 'dark']) {
  test(`shared text links keep underline and keyboard focus states in ${theme}`, { tag: '@site' }, async ({ page }) => {
    await page.goto('/en/ui/');

    await selectTheme(page, theme);

    const links = page.locator('#link [data-preview] a');
    const standard = links.nth(0);
    const muted = links.nth(1);
    const inverse = links.nth(2);

    await expect(standard).toHaveCSS('text-decoration-line', 'underline');

    await expect(muted).toHaveCSS('text-decoration-line', 'none');

    await muted.hover();

    await expect(muted).toHaveCSS('text-decoration-line', 'underline');

    await page.mouse.move(0, 0);

    await muted.focus();

    await page.keyboard.press('Tab');

    await page.keyboard.press('Shift+Tab');

    await expect(muted).toBeFocused();

    await expect(muted).toHaveCSS('text-decoration-line', 'underline');

    await page.keyboard.press('Tab');

    await expect(inverse).toBeFocused();

    await expect(inverse).toHaveCSS('outline-color', 'rgb(255, 255, 255)');

    await expect(inverse).toHaveCSS('outline-width', '2px');

    await expect(inverse).toHaveCSS('outline-style', 'solid');

    await expect(inverse).toHaveAttribute('href', '#forms');

    await expect(
      page.locator('[data-site-header] nav').first().getByRole('link', { name: 'Components', exact: true }),
    ).toHaveCSS('text-decoration-line', 'none');
  });
}
