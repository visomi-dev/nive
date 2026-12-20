import type { Page } from '@playwright/test';

import { register, saveRecoveryKey } from './fixtures';

export const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true });
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const radio = (page: Page, name: string) => page.getByRole('radio', { name, exact: true });
export const pin = '048261';

export async function completeGuidedPinSetup(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

  await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

  await page.getByLabel('Confirm your new PIN', { exact: true }).fill(pin);

  await button(page, 'Set up with PIN').click();

  const recoveryFile = await saveRecoveryKey(page);

  await recoveryFile.delete();
}

export async function startHandoff(page: Page): Promise<void> {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await register(page);
}

export async function reloadGuidedVault(page: Page): Promise<void> {
  await page.reload();

  await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

  await button(page, 'Open with PIN').click();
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
