import type { Locator, Page } from '@playwright/test';

import { expect, register, saveRecoveryWords } from './fixtures';
import { openMoreOptions } from './more-options';

export const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true });
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const radio = (page: Page, name: string) => page.getByRole('radio', { name, exact: true });
export const pin = '048261';

export async function editWelcomeBudget(budget: Locator, label: string): Promise<void> {
  const options = await openMoreOptions(budget);

  await options.getByRole('button', { name: label, exact: true }).click();

  await expect(budget.getByRole('heading', { name: label, exact: true })).toBeVisible();
}

export async function completeGuidedPinSetup(page: Page, { saveWords = true } = {}): Promise<void> {
  await page.getByRole('button', { name: /^Use a PIN$/ }).click();

  await page.getByLabel('Your PIN', { exact: true }).fill(pin);

  await page.getByLabel('Repeat your PIN', { exact: true }).fill(pin);

  await button(page, 'Create PIN').click();

  if (saveWords) {
    await saveRecoveryWords(page);
  }
}

export async function resumeLegacyWelcome(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const response = await fetch('/api/auth/session', { cache: 'no-store' });
    const body: unknown = await response.json();
    const session = body as { user: { id: string } };

    if (!session.user?.id) {
      throw new Error('legacy_checkpoint_requires_signed_in_browser');
    }

    localStorage.setItem(
      `nive:g1:nive:welcome:${session.user.id}`,
      JSON.stringify({
        version: 2,
        step: 'goal',
        goal: 'spend',
        method: 'web',
        period: 'monthly',
        limit: '12000',
        security: null,
        saveId: crypto.randomUUID(),
        importId: crypto.randomUUID(),
      }),
    );
  });

  await page.reload();

  await page
    .getByRole('heading', { name: /What do you want to tackle first\?|¿Qué quieres resolver primero\?/ })
    .waitFor();
}

export async function startHandoff(page: Page): Promise<void> {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await register(page);

  await resumeLegacyWelcome(page);
}

export async function reloadGuidedVault(
  page: Page,
  copy = { pin: 'Your PIN', unlock: 'Unlock with PIN' },
): Promise<void> {
  await page.reload();

  await page.getByLabel(copy.pin, { exact: true }).fill(pin);

  await button(page, copy.unlock).click();
}

export const householdQuestion = 'Do you organize expenses with family?';

export async function finishWithoutHousehold(page: Page, locale = 'en'): Promise<void> {
  if (locale === 'es') {
    await page.getByRole('radio', { name: 'Ahora no', exact: true }).check();

    await button(page, 'Terminar configuración').click();
  } else {
    await radio(page, 'Not now').check();

    await button(page, 'Finish setup').click();
  }
}
