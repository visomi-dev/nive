import type { Page } from '@playwright/test';

export async function enterWelcomeDebtCard(page: Page): Promise<void> {
  await page.getByLabel('Outstanding balance (MXN)', { exact: true }).fill('1450.50');

  await page.getByLabel('Annual rate (%)', { exact: true }).fill('18');

  await page.getByLabel('Minimum monthly payment', { exact: true }).fill('95');

  await page.getByLabel('Payment day of month', { exact: true }).fill('18');

  await page.getByLabel('Statement cut day of month', { exact: true }).fill('6');
}
