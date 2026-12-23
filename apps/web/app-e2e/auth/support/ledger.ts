import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { exampleVaultWorkspacePageSchema } from '@visomi-stack/shared-db';
import type { Locator, Page } from '@playwright/test';
import { Pool } from 'pg';

import { expect, register, saveRecoveryWords } from './fixtures';
import { resumeLegacyWelcome } from './welcome';

export async function signupWithUnavailableBackup(page: Page): Promise<void> {
  await register(page);

  await resumeLegacyWelcome(page);

  const next = page.getByRole('button', { name: 'Continue', exact: true });
  let reservations = 0;

  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/vault/workspaces/setup') {
      reservations++;
    }
  });

  for (const heading of [
    'What do you want to tackle first?',
    'How often do you get paid?',
    'How do you want to start?',
    'How much do you want to spend each month?',
  ]) {
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();

    await next.click();
  }

  const secure = page.getByRole('region', { name: 'Create your vault', exact: true });

  await expect(secure.getByRole('alert')).toHaveText('Data backups are unavailable right now.');

  await expect(secure.getByRole('button', { name: 'Try again', exact: true })).toBeEnabled();

  await expect(secure.getByRole('radio')).toHaveCount(0);

  expect(reservations).toBe(0);

  await secure.getByRole('link', { name: 'Go to Home', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
}

export const openPersonal = (page: Page) =>
  page.locator('app-vault-page').getByRole('link', { name: /^(Open personal finances|Abrir finanzas personales)$/ });

export const ledgerAccount = (page: Page, name: string) =>
  page
    .locator('section[aria-labelledby="personal-accounts"]')
    .getByRole('listitem')
    .filter({ has: page.getByText(name, { exact: true }) })
    .filter({ has: page.getByText('· MXN 0.00', { exact: true }) });

export const vaultSync = (page: Page) => page.locator('app-vault-sync-indicator').getByRole('status');

export async function setLedgerDay(page: Page, date: string): Promise<void> {
  const wallClock = await page.evaluateHandle(() => Date.now);

  try {
    await page.clock.setFixedTime(new Date(`${date}T12:00:00`));

    await wallClock.evaluate((now) => {
      // Vault idle deadlines and signed operation IDs still use real time.
      Date.now = now;
      window.dispatchEvent(new Event('focus'));
    });
  } finally {
    await wallClock.dispose();
  }
}

async function submitLedgerAccount(page: Page, name: string): Promise<void> {
  const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });

  await accounts.getByRole('textbox', { name: 'Account name', exact: true }).fill(name);

  await accounts.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('MXN');

  await accounts.getByRole('button', { name: 'Add account', exact: true }).click();
}

export async function createLedgerAccount(page: Page, name: string) {
  await submitLedgerAccount(page, name);

  await expect(ledgerAccount(page, name)).toBeVisible();
}

export async function completeVaultPull<T>(page: Page, perform: () => Promise<T>): Promise<T> {
  const [response, result] = await Promise.all([
    page.waitForResponse((candidate) => candidate.url().endsWith('/sync/pull')),
    perform(),
  ]);

  expect(response.ok(), `Vault pull returned HTTP ${response.status()}`).toBe(true);

  return result;
}

export async function publishLedgerAccount(page: Page, name: string) {
  const inVault = /\/vault(?:\/unlock)?$/.test(new URL(page.url()).pathname);

  if (inVault) {
    await completeVaultPull(page, () => openPersonal(page).click());
  }

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  const [response] = await completeVaultPull(page, () =>
    Promise.all([
      page.waitForResponse((candidate) => candidate.url().endsWith('/sync/push')),
      submitLedgerAccount(page, name),
    ]),
  );

  expect(response.ok()).toBe(true);

  await expect(ledgerAccount(page, name)).toBeVisible();

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  if (!inVault) {
    return;
  }

  await completeVaultPull(page, () => page.goBack());

  await expect(openPersonal(page)).toBeVisible();
}

export async function expectLedgerAccount(page: Page, name: string, unlockOptions?: { timeout: number }) {
  const personal = openPersonal(page);

  await expect(personal).toBeVisible(unlockOptions);

  const vaultUrl = page.url();

  await personal.click();

  await expect(ledgerAccount(page, name)).toBeVisible();

  await page.goBack();

  await expect(page).toHaveURL(vaultUrl);

  await expect(openPersonal(page)).toBeVisible();
}

export async function setupPersonalVault(page: Page, method: 'pin' | 'passkey', pin = '048261') {
  await expect(page).toHaveURL(
    (url) =>
      /^\/(en|es)\/welcome$/.test(url.pathname) && /^\/personal(?:[?#]|$)/.test(url.searchParams.get('returnTo') ?? ''),
  );

  // Use the direct vault setup screen when the test needs an empty ledger.
  const setup = new URL(page.url());

  setup.pathname = setup.pathname.replace(/\/welcome$/, '/vault');

  await page.goto(setup.href);

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  if (method === 'pin') {
    await page.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

    await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

    await page.getByLabel('Confirm your new PIN', { exact: true }).fill(pin);

    await page.getByRole('button', { name: 'Set up with PIN', exact: true }).click();
  } else {
    await page.getByRole('button', { name: 'Set up with a passkey', exact: true }).click();
  }

  const words = await saveRecoveryWords(page);

  await expect(page).toHaveURL(/\/(en|es)\/personal(?:[?#]|$)/);

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  return words;
}

export async function compactBrowserLedger(page: Page) {
  const workspace = await page.request.get('/api/vault/workspaces');

  expect(workspace.ok()).toBe(true);

  const listing: unknown = await workspace.json();
  const {
    items: [{ tenantId, scopeId }],
  } = exampleVaultWorkspacePageSchema.parse(listing);
  const database = await readFile(join(process.env['E2E_TELEMETRY_DIR']!, 'database.json'), 'utf8');
  const pool = new Pool({ connectionString: JSON.parse(database).url as string });

  try {
    await expect
      .poll(async () => {
        const result = await pool.query<{ signed: boolean }>(
          'SELECT snapshot_proof IS NOT NULL AS signed FROM vault_opaque_streams WHERE scope_id = $1',
          [scopeId],
        );

        return result.rows[0]?.signed;
      })
      .toBe(true);

    await pool.query("UPDATE vault_opaque_events SET created_at = now() - interval '31 days' WHERE scope_id = $1", [
      scopeId,
    ]);
  } finally {
    await pool.end();
  }

  const result = await page.evaluate(
    async ({ tenantId: tenant, scopeId: scope }) => {
      const session = await fetch('/api/auth/session');
      const auth: { csrfToken: string } = await session.json();
      const response = await fetch(
        `/api/vault/tenants/${tenant}/scopes/${scope}/domains/private-resources/maintenance`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': auth.csrfToken },
          body: JSON.stringify({ limit: 10 }),
        },
      );

      const body: unknown = await response.json();

      return { status: response.status, body };
    },
    { tenantId, scopeId },
  );

  expect(result).toMatchObject({ status: 200, body: { events: 1, publishedObjects: 0 } });
}

export async function expectCenteredCard(card: Locator): Promise<void> {
  await expect(card).toBeVisible();

  const offset = await card.evaluate((element) => {
    const cardBounds = element.getBoundingClientRect();
    const container = element.parentElement!.getBoundingClientRect();

    return Math.abs(cardBounds.left + cardBounds.width / 2 - (container.left + container.width / 2));
  });

  expect(offset).toBeLessThanOrEqual(1);
}
