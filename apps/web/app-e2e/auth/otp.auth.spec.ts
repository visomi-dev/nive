import type { Locator } from '@playwright/test';

import { confirmChange } from './support/change-confirmation';
import { expect, expectOneTimeCode, test, address, signup, submitEmailEntry, surfacePath } from './support/fixtures';
import { expectCenteredDigits } from './support/pin-layout';

async function expectPinLayout(widget: Locator): Promise<void> {
  await widget.scrollIntoViewIfNeeded();

  const layout = await widget.evaluate((element) => {
    const { left, right, top, height } = element.getBoundingClientRect();
    const field = element.closest('app-field')!;
    const fieldStyle = getComputedStyle(field);
    const availableWidth = field.clientWidth - parseFloat(fieldStyle.paddingLeft) - parseFloat(fieldStyle.paddingRight);
    const slots = Array.from(element.querySelectorAll('.slot'), (slot) => slot.getBoundingClientRect());
    const control = element.querySelector('input');
    const last = slots.at(-1);

    if (!last) {
      throw new Error('OTP slots are missing');
    }

    return {
      widthDifference: Math.abs(parseFloat(getComputedStyle(element).width) - availableWidth),
      slotWidthDifference: Math.max(...slots.map((slot) => slot.width)) - Math.min(...slots.map((slot) => slot.width)),
      firstInset: Math.abs(slots[0].left - left),
      lastInset: Math.abs(right - last.right),
      right,
      viewport: window.innerWidth,
      fieldOverflow: field.scrollWidth - field.clientWidth,
      reachesLastSlot: document.elementFromPoint(right - 1, top + height / 2) === control,
      hitsOutside: document.elementFromPoint(right + 1, top + height / 2) === control,
    };
  });

  expect(layout.widthDifference).toBeLessThanOrEqual(1);
  expect(layout.slotWidthDifference).toBeLessThanOrEqual(1);
  expect(layout.firstInset).toBeLessThanOrEqual(1);
  expect(layout.lastInset).toBeLessThanOrEqual(1);
  expect(layout.right).toBeLessThanOrEqual(layout.viewport);
  expect(layout.fieldOverflow).toBeLessThanOrEqual(1);
  expect(layout.reachesLastSlot).toBe(true);
  expect(layout.hitsOutside).toBe(false);
}

test('renders password PIN boxes independently of native input scrolling', { tag: '@otp' }, async ({ page }) => {
  await signup(page);

  await page.goto('/app/en/vault');

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  await page.getByRole('button', { name: /^Use a PIN$/ }).click();

  const pin = page.getByLabel('Your PIN', { exact: true });
  const widget = pin.locator('..');
  const slots = widget.locator('.slot');

  // Force wide native password glyphs even on systems with narrower default glyphs.
  await pin.evaluate((input) => input.style.setProperty('font-size', '512px'));

  for (const width of [390, 1366]) {
    await page.setViewportSize({ width, height: 844 });

    await page.emulateMedia({ colorScheme: width === 390 ? 'light' : 'dark', reducedMotion: 'reduce' });

    await pin.fill('');

    await pin.pressSequentially('0');

    await expect(slots.nth(1)).toHaveClass('slot active caret');

    await pin.pressSequentially('48261');

    await expect(pin).toHaveValue('048261');

    await expect(slots).toHaveText(Array(6).fill('•'));

    await expect(slots.last()).toHaveClass('slot active');

    await expect(widget.locator('.slot.caret')).toHaveCount(0);

    const scroll = await pin.evaluate((input) => {
      input.scrollLeft = input.scrollWidth;

      return input.scrollLeft;
    });

    expect(scroll).toBeGreaterThan(0);

    await expectPinLayout(widget);

    await expectCenteredDigits(widget);

    await pin.press('Home');

    await expect(slots.first()).toHaveClass('slot active caret');

    // The native input receives the click at the fourth box's center.
    const box = await slots.nth(3).boundingBox();
    const { x, y, width: slotWidth, height } = box!;

    await page.mouse.click(x + slotWidth / 2, y + height / 2);

    await expect(slots.nth(3)).toHaveClass('slot active caret');

    await expect(pin).toHaveJSProperty('selectionStart', 3);

    await pin.press('Backspace');

    await expect(pin).toHaveValue('04261');

    await expect(slots.nth(2)).toHaveClass('slot active caret');

    await pin.press('8');

    await pin.press('ControlOrMeta+a');

    await expect(widget.locator('.slot.selected')).toHaveText(Array(6).fill('•'));

    await expect(slots.first()).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

    await expect(widget.locator('.slot.caret')).toHaveCount(0);

    await pin.press('9');

    await expect(pin).toHaveValue('9');

    await expect(slots).toHaveText(['•', '', '', '', '', '']);

    await expect(slots.nth(1)).toHaveClass('slot active caret');

    await expect(widget.locator('.slot.selected')).toHaveCount(0);
  }
});

for (const locale of ['en', 'es']) {
  const spanish = locale === 'es';

  test(
    `${locale} email change code keeps native editing and explicit submission`,
    { tag: '@otp' },
    async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 700 });

      await page.emulateMedia({ colorScheme: spanish ? 'dark' : 'light' });

      const email = await signup(page);

      await page.goto(surfacePath('app', `/${locale}/account`));

      await submitEmailEntry(page, address());

      await confirmChange(page, { email }, locale);

      await expect(
        page.getByRole('heading', { name: spanish ? 'Revisa tu correo nuevo' : 'Check your new email', exact: true }),
      ).toBeFocused();

      const code = page.getByRole('textbox', { name: spanish ? 'Código de verificación' : 'Verification code' });
      const verify = page.getByRole('button', { name: spanish ? 'Verificar' : 'Verify', exact: true });
      const error = page.locator('#verification-code-error');
      const slots = page.locator('app-pin-input .slot');
      const widget = page.locator('app-pin-input > div');

      await expect(code).toBeEnabled();

      await expect(code).toHaveAccessibleDescription(spanish ? '6 dígitos' : '6 digits');

      await expectOneTimeCode(code);

      await expect(slots).toHaveCount(6);

      await verify.click();

      await expect(code).toBeFocused();

      await expect(code).toHaveAttribute('aria-invalid', 'true');

      await expect(error).toBeVisible();

      await expect(code).toHaveAccessibleDescription(
        spanish ? '6 dígitos Completa este campo.' : '6 digits Complete this field.',
      );

      let submitted: unknown;

      await page.route('**/api/auth/email/change/verify', (route) => {
        submitted = route.request().postDataJSON().code;

        return route.fulfill({ status: 400, json: { error: 'invalid_credentials' } });
      });

      await page.evaluate(() => {
        const source = document.createElement('textarea');

        source.id = 'synthetic-code-clipboard';
        source.value = '00 12-34';
        document.body.append(source);
      });

      const source = page.locator('#synthetic-code-clipboard');

      await source.press('ControlOrMeta+a');

      await source.press('ControlOrMeta+c');

      await source.evaluate((element) => element.remove());

      for (const width of [390, 1366]) {
        await page.setViewportSize({ width, height: 700 });

        await code.fill('999999');

        await code.press('ControlOrMeta+a');

        await code.press('ControlOrMeta+v');

        await expect(code).toHaveValue('001234');

        await expect(slots).toHaveText([...'001234']);

        await expectPinLayout(widget);

        await expectCenteredDigits(widget);

        // Model the replacement event sent when the browser supplies a whole one-time code.
        await code.evaluate((input: HTMLInputElement) => {
          input.value = '56 78-90';
          input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }));
        });

        await expect(code).toHaveValue('567890');

        await expect(slots).toHaveText([...'567890']);
      }

      await page.setViewportSize({ width: 320, height: 700 });

      expect(submitted).toBeUndefined();

      await code.press('ControlOrMeta+a');

      await code.press('Backspace');

      await code.pressSequentially('001234');

      await expectPinLayout(widget);

      await expectCenteredDigits(widget);

      const field = page.locator('app-field').filter({ has: widget });
      const previousWidth = await field.evaluate((element: HTMLElement) => {
        const width = element.style.inlineSize;

        element.style.inlineSize = '127px';

        return width;
      });

      try {
        await expectPinLayout(widget);

        await expectCenteredDigits(widget);
      } finally {
        await field.evaluate((element: HTMLElement, width) => (element.style.inlineSize = width), previousWidth);
      }

      await code.press('ControlOrMeta+a');

      await code.press('ControlOrMeta+x');

      await expect(code).toHaveValue('');

      await code.press('ControlOrMeta+v');

      await expect(code).toHaveValue('001234');

      await code.press('ArrowLeft');

      await code.press('Shift+ArrowLeft');

      await expect(widget.locator('.slot.selected')).toHaveText(['3']);

      await code.press('7');

      await expect(code).toHaveValue('001274');

      await code.press('Backspace');

      await expect(code).toHaveValue('00124');

      await code.press('7');

      await code.press('Tab');

      await expect(code).toHaveValue('001274');

      await expect(verify).toBeFocused();

      await expect(code).not.toHaveAttribute('aria-invalid', 'true');

      await expect(code).toHaveAccessibleDescription(spanish ? '6 dígitos' : '6 digits');

      await verify.press('Shift+Tab');

      await expect(code).toBeFocused();

      await expect(widget).toHaveCSS('outline-style', 'solid');

      await code.press('End');

      await page.setViewportSize({ width: 1024, height: 700 });

      await expectPinLayout(widget);

      await expectCenteredDigits(widget);

      // 640 physical CSS pixels at 200% CSS zoom approximate a 320px layout viewport.
      await page.setViewportSize({ width: 640, height: 700 });

      await page.evaluate(() => (document.documentElement.style.zoom = '2'));

      const rightmostSlotFits = await slots
        .last()
        .evaluate((slot) => slot.getBoundingClientRect().right <= window.innerWidth);

      expect(rightmostSlotFits).toBe(true);

      await expectPinLayout(widget);

      expect(submitted).toBeUndefined();

      await verify.click();

      await expect(page.getByRole('alert')).toBeVisible();

      expect(submitted).toBe('001274');

      await expect(code).toHaveValue('');

      await expect(error).toBeHidden();
    },
  );
}
