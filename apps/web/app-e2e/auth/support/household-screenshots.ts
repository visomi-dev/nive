import type { Locator, Page } from '@playwright/test';

import { openMoreOptions } from './more-options';
import { expect, test, waitForRequestWindow } from './fixtures';
import { householdPin, householdSync, openHousehold } from './household';

export const finalScreenshots = process.env['HOUSEHOLD_FINAL_SCREENSHOTS'] === '1';

export async function captureHousehold(page: Page, scene: string, locale = 'en'): Promise<void> {
  const directory = process.env['HOUSEHOLD_SCREENSHOT_DIR'];

  if (!directory || test.info().project.name !== 'auth-chromium') {
    return;
  }

  if (finalScreenshots && locale !== 'es') {
    return;
  }

  const viewports = [
    [390, 'light'],
    [390, 'dark'],
    [1280, 'light'],
  ] as const;

  const spanish = viewports.slice(0, finalScreenshots && scene === 'summary' ? 2 : 1);

  for (const [width, colorScheme] of locale === 'es' ? spanish : viewports) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });

    await page.emulateMedia({ colorScheme });

    await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

    await page.evaluate(async () => {
      await document.fonts.ready;

      window.scrollTo(0, 0);
    });

    await page.mouse.move(0, 0);

    const name = locale === 'es' ? `${scene}-es` : scene;

    await page.screenshot({ path: `${directory}/${name}-${width}-${colorScheme}.png`, animations: 'disabled' });
  }

  await page.setViewportSize({ width: 390, height: 844 });
}

export async function captureSpanishHousehold(page: Page, scene: 'no-household' | 'no-expenses'): Promise<void> {
  if (!finalScreenshots) {
    return;
  }

  await waitForRequestWindow();

  await page.goto('/app/es/household');

  if (scene === 'no-expenses') {
    const pin = page.getByLabel('Tu PIN', { exact: true });

    await expect(pin).toBeVisible(householdSync);

    await captureHousehold(page, 'locked', 'es');

    await pin.fill(householdPin);

    await expect(page.getByRole('heading', { name: 'Casa del Fresno', exact: true })).toBeVisible(householdSync);
  } else {
    await expect(page.getByRole('button', { name: 'Crear el Hogar', exact: true })).toBeVisible(householdSync);
  }

  await captureHousehold(page, scene, 'es');

  await waitForRequestWindow();

  await page.goto('/app/en/household');

  if (scene === 'no-expenses') {
    await openHousehold(page, householdPin);
  }
}

export async function captureSpanishTopics(page: Page): Promise<void> {
  if (!finalScreenshots) {
    return;
  }

  const expenseOptions = await openMoreOptions(page);

  await expenseOptions.getByRole('link', { name: 'Editar', exact: true }).click();

  await expect(page.getByLabel('Descripción', { exact: true })).toHaveValue('Despensa');

  await captureHousehold(page, 'edit', 'es');

  await page.getByRole('link', { name: 'Cancelar', exact: true }).click();

  for (const [name, path, scene] of [
    ['Agregar gasto', 'add', 'add'],
    ['Agregar aportación', 'contribution', 'add-contribution'],
    ['Gastos recurrentes', 'recurring', 'recurring'],
  ]) {
    await page.getByRole('link', { name, exact: true }).click();

    await expect(page).toHaveURL(`/app/es/household/expenses/${path}`);

    await expect(page.locator('#household-view')).toBeVisible(householdSync);

    await captureHousehold(page, scene, 'es');

    await page.getByRole('link', { name: 'Gastos y aportaciones', exact: true }).click();

    await expect(page).toHaveURL('/app/es/household/expenses');
  }
}

export async function captureSpanishProfile(page: Page, settings: Locator): Promise<void> {
  if (!finalScreenshots) {
    return;
  }

  await page.getByRole('link', { name: 'Tu nombre en el hogar', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Tu nombre en el hogar', level: 1 })).toBeVisible();

  await captureHousehold(page, 'profile', 'es');

  await settings.click();
}

export async function captureSpanishOffline(page: Page): Promise<void> {
  if (!finalScreenshots) {
    return;
  }

  await page.getByRole('button', { name: 'Cancelar', exact: true }).click();

  await page.context().setOffline(true);

  try {
    await expect(page.getByText('Conéctate a internet para abrir tu Hogar.')).toBeVisible();

    await captureHousehold(page, 'attention-offline', 'es');
  } finally {
    await page.context().setOffline(false);
  }
}

export async function captureSpanishInvite(recipient: Page, url: string): Promise<void> {
  if (!finalScreenshots) {
    return;
  }

  const spanish = await recipient.context().newPage();

  try {
    await spanish.goto(url.replace('/en/', '/es/'));

    await expect(spanish.getByRole('button', { name: 'Aceptar invitación', exact: true })).toBeVisible(householdSync);

    await captureHousehold(spanish, 'invite', 'es');
  } finally {
    await spanish.close();
  }
}

export async function captureSpanishCopy(
  page: Page,
  url: URL,
  copyHouseholdPin: string,
  personalPin: string,
): Promise<void> {
  if (!finalScreenshots || test.info().project.name !== 'auth-chromium') {
    return;
  }

  await waitForRequestWindow();

  const spanish = await page.context().newPage();

  try {
    await spanish.emulateMedia({ colorScheme: 'light' });

    await spanish.goto(url.href.replace('/en/', '/es/'));

    await spanish.getByLabel('Tu PIN', { exact: true }).fill(copyHouseholdPin, householdSync);

    const form = spanish.locator('app-household-copy-form');
    const personalUnlock = form.getByLabel('Tu PIN', { exact: true });
    const choice = form.getByRole('combobox', { name: 'Compartir como', exact: true });

    await expect(personalUnlock.or(choice).first()).toBeVisible(householdSync);

    const needsPin = await personalUnlock.isVisible();

    if (needsPin) {
      await personalUnlock.fill(personalPin);
    }

    await expect(choice).toBeVisible(householdSync);

    await captureHousehold(spanish, 'copy', 'es');
  } finally {
    await spanish.close();
  }
}
