import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { authClientHeaders, expect, password } from './fixtures';

export async function submitResetWords(page: Page, words: string, email?: string) {
  const field = page.getByLabel('Your 12 words', { exact: true });
  const check = page.getByRole('button', { name: 'Check my words', exact: true });

  if (email) {
    const confirm = page.getByRole('heading', { name: 'Confirm it’s you', exact: true });

    await expect(confirm.or(field)).toBeVisible({ timeout: 20_000 });

    const requiresVerification = await confirm.isVisible();

    if (requiresVerification) {
      await verifyResetAccount(page, email);
    }
  }

  await field.fill(words);

  await Promise.all([page.waitForResponse('**/recovery-copies'), check.click()]);
}

export async function verifyResetAccount(page: Page, email: string) {
  const pairing = new URL(page.url());

  pairing.searchParams.delete('reset');
  const previous = await readMailCode(email);

  await page.getByRole('link', { name: 'Continue', exact: true }).click();

  await page.getByLabel('Current password', { exact: true }).fill(password);

  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  await expect.poll(() => readMailCode(email)).not.toBe(previous);

  const code = await readMailCode(email);

  await page.getByLabel('Verification code', { exact: true }).fill(code);

  await page.getByRole('button', { name: 'Verify', exact: true }).click();

  await expect(page).toHaveURL(
    (returned) => {
      const query = new URLSearchParams(returned.search);
      const reset = returned.hash === '#forgot-pin' || query.get('reset') === 'pin';

      query.delete('reset');

      return (
        reset &&
        returned.origin === pairing.origin &&
        returned.pathname === pairing.pathname &&
        query.toString() === pairing.searchParams.toString()
      );
    },
    { timeout: 20_000 },
  );

  await page.context().setExtraHTTPHeaders(authClientHeaders());

  await expect(page.getByLabel('Your 12 words', { exact: true })).toHaveValue('');
}

export async function enterResetPin(page: Page, pin: string) {
  await page.getByLabel('New PIN', { exact: true }).fill(pin, { timeout: 20_000 });

  await page.getByLabel('Repeat your PIN', { exact: true }).fill(pin);

  await page.getByRole('button', { name: 'Save new PIN', exact: true }).click();
}

export const forgotPin = (page: Page) => page.getByRole('link', { name: 'I forgot my PIN', exact: true });
