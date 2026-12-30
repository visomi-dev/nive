import { join } from 'node:path';

import { localCalendarDate } from '@nive/finance';
import type { Locator, Page } from '@playwright/test';

import { authClientHeaders, expect, signup, test, waitForRequestWindow } from './support/fixtures';
import {
  createHousehold,
  householdHome,
  householdPin,
  householdSync,
  joinHousehold,
  localPin,
  openHousehold,
} from './support/household';
import { beginMovement, personalTopic, seedLedgerMovement, setupPersonalVault, vaultSync } from './support/ledger';

const cardName = 'Tarjeta privada de prueba';
const accountLabel = 'Tarjeta';
const purchase = 'Despensa de prueba';
const cashName = 'Efectivo de prueba';
const pin = '048261';

test.use({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', actionTimeout: 25_000 });

async function capture(page: Page, scene: string, anchor: Locator) {
  const directory = process.env['VIS635_SHOTS'];

  if (!directory) {
    return;
  }

  for (const [width, height, colorScheme] of [
    [390, 844, 'light'],
    [390, 844, 'dark'],
    [320, 700, 'light'],
    [1366, 768, 'light'],
    [1920, 1080, 'light'],
  ] as const) {
    await page.setViewportSize({ width, height });

    await page.emulateMedia({ colorScheme });

    await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

    await page.evaluate(() => document.fonts.ready);

    await anchor.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);

    expect(scrollWidth).toBeLessThanOrEqual(width);

    await page.screenshot({
      path: join(directory, `${scene}-es-${width}x${height}-${colorScheme}.png`),
      animations: 'disabled',
    });
  }

  await page.setViewportSize({ width: 390, height: 844 });
}

async function unlockSpanish(page: Page, ready: Locator, code: string) {
  const unlock = page.getByLabel('Tu PIN', { exact: true });

  await expect(unlock.or(ready).first()).toBeVisible(householdSync);

  const locked = await unlock.isVisible();

  if (locked) {
    await unlock.fill(code);
  }

  await expect(ready).toBeVisible(householdSync);
}

async function addAccount(page: Page, name: string, card = false) {
  await personalTopic(page, 'accounts');

  await page.getByRole('link', { name: 'Add account', exact: true }).click();

  const form = page.locator('app-personal-accounts');

  await form.getByLabel('Account name', { exact: true }).fill(name);

  if (card) {
    await form.getByLabel('Account type', { exact: true }).selectOption({ label: 'Credit card' });

    await form.getByLabel('Annual rate (%)', { exact: true }).fill('12');

    await form.getByLabel('Minimum monthly payment', { exact: true }).fill('5');

    await form.getByLabel('Payment day of month', { exact: true }).fill('25');

    await form.getByLabel('Statement cut day of month', { exact: true }).fill('20');
  }

  await form.locator('#personal-account-opening').fill(card ? '0' : '200');

  await form.getByRole('button', { name: 'Add account', exact: true }).click();

  if (card) {
    await page.getByRole('dialog', { name: 'Add this account?' }).getByRole('button', { name: 'Add account' }).click();
  }

  await expect(form.getByRole('status')).toHaveText('Account added.', householdSync);
}

test(
  'shares a personal card charge using only the reviewed label',
  { tag: ['@household', '@personal'] },
  async ({ page, browser, baseURL }) => {
    test.setTimeout(300_000);

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await addAccount(page, cashName);

    await addAccount(page, cardName, true);

    await seedLedgerMovement(page, cardName, {
      kind: 'expense',
      date: localCalendarDate(),
      amountMinor: '8500',
      note: purchase,
      category: 'Despensa',
    });

    const payment = await beginMovement(page, 'Transfer');

    await payment.getByLabel('Source account', { exact: true }).selectOption({ label: `${cashName} (MXN)` });

    await payment.getByLabel('Destination account', { exact: true }).selectOption({ label: `${cardName} (MXN)` });

    await payment.getByLabel('Amount', { exact: true }).fill('85');

    await payment.getByLabel('Note', { exact: true }).fill('Pago de tarjeta de prueba');

    await payment.getByRole('button', { name: 'Save movement', exact: true }).click();

    await expect(page.locator('app-personal-movements').getByRole('status')).toHaveText(
      'Movement saved.',
      householdSync,
    );

    await householdHome(page);

    await createHousehold(page);

    await waitForRequestWindow(25);

    await page.goto('/app/es/personal/movements');

    const movement = page.getByRole('link', { name: new RegExp(purchase) });

    await unlockSpanish(page, movement, pin);

    await movement.click();

    const shareButton = page.getByRole('button', { name: 'Compartir con el hogar', exact: true });

    await expect(shareButton).toBeVisible(householdSync);

    const detailUrl = page.url();

    await shareButton.click();

    const share = page.locator('app-household-copy-form');
    const label = share.getByLabel('Nombre de la cuenta (opcional)', { exact: true });

    await unlockSpanish(page, label, householdPin);

    await expect(label).toHaveValue(cardName);

    await expect(label).toHaveAccessibleDescription('Quienes forman parte del Hogar pueden ver este nombre.');

    await capture(page, 'sharing-form', label);

    await label.fill(accountLabel);

    await share.getByRole('button', { name: 'Compartir este gasto', exact: true }).click();

    await expect(page).toHaveURL(detailUrl, householdSync);

    const marker = page.getByText(/^Para el Hogar ·/);

    await expect(marker).toBeVisible(householdSync);

    await capture(page, 'movement-detail', marker);

    await page.getByRole('link', { name: 'Volver a Movimientos', exact: true }).click();

    const shared = page.getByRole('region', { name: 'Para el Hogar', exact: true });

    await expect(shared).toContainText('$85', householdSync);

    await expect(shared.getByText(cardName, { exact: true })).toBeVisible();

    await expect(movement).toContainText('Para el Hogar');

    await page.locator('#personal-movement-months-toggle').click();

    const month = page.locator('#personal-movement-months button:has(time)').first();

    await expect(month).toContainText('$0');

    await month.click();

    await capture(page, 'personal-month', shared.getByRole('heading'));

    await waitForRequestWindow(25);

    await page.goto('/app/en/household');

    await openHousehold(page, householdPin);

    const context = await browser.newContext({
      baseURL,
      extraHTTPHeaders: authClientHeaders(),
      viewport: { width: 390, height: 844 },
    });

    try {
      const member = await context.newPage();
      const email = await signup(member);

      await joinHousehold(page, member, email, 'Synthetic household member');

      await waitForRequestWindow();

      await member.goto('/app/es/household/expenses');

      const expense = member.getByRole('link', { name: new RegExp(purchase) });

      await unlockSpanish(member, expense, localPin);

      await expect(expense).toHaveCount(1);

      await expense.click();

      const account = member.getByText('Nombre de la cuenta', { exact: true });

      await expect(account).toBeVisible(householdSync);

      await expect(member.getByText(accountLabel, { exact: true })).toBeVisible();

      await expect(member.getByRole('main')).not.toContainText(cardName);

      await expect(member.getByRole('main')).not.toContainText(cashName);

      await expect(member.getByRole('main')).not.toContainText('Pago de tarjeta de prueba');

      await expect(vaultSync(member)).toHaveText('Tus datos están sincronizados', householdSync);

      await capture(member, 'household-expense-detail', account);
    } finally {
      await context.close();
    }
  },
);
