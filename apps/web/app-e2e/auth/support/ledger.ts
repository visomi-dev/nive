import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { formatMoney, type MovementInput } from '@nive/finance';
import { exampleVaultWorkspacePageSchema } from '@visomi-stack/shared-db';
import type { Locator, Page } from '@playwright/test';
import { Pool } from 'pg';

import { expect, openVaultSecurity, register, saveRecoveryWords } from './fixtures';
import { openOverviewShortcuts } from './more-options';
import { attachVaultReturnHistory } from './vault-return-history';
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

export async function openPersonalVaultDetails(page: Page) {
  const security = await openVaultSecurity(page);

  await security.getByRole('link', { name: 'Vaults', exact: true }).click();

  await page.getByRole('button', { name: /^Personal vault/ }).click();

  await expect(openPersonal(page)).toBeVisible();
}

export const ledgerAccount = (page: Page, name: string) =>
  page
    .locator('section[aria-labelledby="personal-accounts"]')
    .getByRole('listitem')
    .filter({ has: page.getByText(name, { exact: true }) })
    .filter({ has: page.getByText(/^(No balance yet|Sin saldo)$/) });

export function personalLedger(page: Page) {
  const accounts = page.locator('app-personal-accounts').getByRole('region', { name: 'Accounts', exact: true });
  const movements = page.locator('app-personal-movements');
  const movementRows = movements.getByRole('list', { name: 'Movement list' }).locator('[data-movement-row]');
  const budgetRows = page.getByRole('list', { name: 'Budget lines' }).locator(':scope > li');

  return { accounts, movements, movementRows, budgetRows };
}

export const vaultSync = (page: Page) => page.locator('app-vault-sync-indicator [data-sync-status]');

export async function setLedgerDay(page: Page, date: string): Promise<void> {
  const wallClock = await page.evaluateHandle(() => {
    const now = Date.now;

    // Playwright starts its clock at 1970 and sets the day in a later step. An enumerable function survives that swap.
    Object.defineProperty(Date, 'now', { value: now, configurable: true, enumerable: true, writable: true });

    return now;
  });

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

export async function personalTopic(page: Page, topic: string) {
  const target = `/personal/${topic}`;
  const pathname = () => new URL(page.url()).pathname.replace(/^\/app\/(en|es)/, '');
  const indexBack = page.getByRole('link', { name: /^(Back to Personal|Volver a Personal)$/ });
  const parent = /^\/personal\/([^/]+)\//.exec(pathname())?.[1];

  if (parent) {
    const previous = page.getByRole('link', {
      name: /^(Back to (Accounts|Movements|Budget|Goals|Debts|Shopping)|Volver a (Cuentas|Movimientos|Presupuesto|Metas|Deudas|Compras))$/,
    });

    await previous.click();

    await expect(page).toHaveURL(new RegExp(`/personal/${parent}(?:[?#]|$)`));
  }

  if (pathname() === target) {
    await expect(indexBack).toBeVisible();

    return;
  }

  if (pathname().startsWith('/personal/')) {
    await indexBack.click();
  } else if (pathname() !== '/personal') {
    await page
      .getByRole('navigation', { name: /^(Primary navigation|Navegación principal)$/ })
      .getByRole('link', { name: 'Personal', exact: true })
      .click();
  }

  await expect(page).toHaveURL(/\/personal(?:[?#]|$)/);

  const index = page.locator('app-personal-index');

  if (topic === 'movements') {
    await index.locator('a[href$="/personal/movements"], a[href*="/personal/movements?"]').click();
  } else if (topic === 'accounts') {
    const all = index.getByRole('link', { name: /^(View all accounts|Ver todas las cuentas)$/ });
    const add = index.getByRole('link', { name: /^(Add account|Agregar cuenta)$/ });

    await expect(all.or(add).first()).toBeVisible();

    const hasAccountList = await all.isVisible();

    if (hasAccountList) {
      await all.click();
    } else {
      await add.click();

      await page.getByRole('link', { name: /^(Back to Accounts|Volver a Cuentas)$/ }).click();
    }
  } else {
    const shortcuts = await openOverviewShortcuts(index, 'personal');

    await shortcuts.locator(`a[href$="${target}"], a[href*="${target}?"]`).click();
  }

  await expect(page).toHaveURL(new RegExp(`${target}(?:[?#]|$)`));

  await expect(indexBack).toBeVisible();
}

export function navigateWithinVault(page: Page, destination: string) {
  return page.evaluate((url) => {
    history.pushState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, destination);
}

export async function lockPersonalVault(page: Page, options?: { stayInSecurity: boolean }) {
  const returnUrl = page.url();
  const security = await openVaultSecurity(page);

  await security.getByRole('button', { name: 'Lock now', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible();

  if (options?.stayInSecurity) {
    return;
  }

  await page.evaluate(() => history.go(-2));

  await expect(page).toHaveURL(returnUrl);
}

export async function beginMovement(page: Page, kind: 'Expense' | 'Income' | 'Transfer') {
  await personalTopic(page, 'movements');

  const movements = page.getByRole('region', { name: 'Movements' });

  await movements.getByRole('link', { name: 'Add movement', exact: true }).click();

  await page.getByRole('main').getByRole('link', { name: kind, exact: true }).click();

  return page.locator('app-movement-editor');
}

export async function seedLedgerMovement(
  page: Page,
  account: string,
  movement: Pick<MovementInput, 'date' | 'note' | 'amountMinor'> & { kind: 'expense' | 'income'; category?: string },
  configure?: (editor: Locator) => Promise<void>,
) {
  const editor = await beginMovement(page, movement.kind === 'income' ? 'Income' : 'Expense');

  await editor.getByText('Change note, account or date', { exact: true }).click();

  await editor.getByLabel('Source account', { exact: true }).selectOption({ label: `${account} (MXN)` });

  await editor.getByLabel('Date', { exact: true }).fill(movement.date);

  await editor.getByLabel('Amount', { exact: true }).fill(formatMoney(movement.amountMinor, 'MXN'));

  await editor.getByLabel('Note', { exact: true }).fill(movement.note);

  if (movement.category) {
    await editor.getByRole('textbox', { name: 'Category', exact: true }).fill(movement.category);
  }

  await configure?.(editor);

  await editor.getByRole('button', { name: 'Save movement', exact: true }).click();

  await expect(page.locator('app-personal-movements').getByRole('status')).toHaveText('Movement saved.');

  await personalTopic(page, 'movements');

  await expect(
    page.getByRole('list', { name: 'Movement list' }).getByText(movement.note, { exact: true }),
  ).toBeVisible();
}

export async function submitLedgerAccount(page: Page, name: string) {
  const index = page.locator('app-personal-index');
  const accountsPage = page.locator('app-personal-accounts');
  const onOverview = /\/personal$/.test(new URL(page.url()).pathname);

  if (!onOverview) {
    await personalTopic(page, 'accounts');
  }

  await (onOverview ? index : accountsPage).getByRole('link', { name: 'Add account', exact: true }).click();

  const accounts = page.locator('app-personal-accounts');
  const submit = accounts.getByRole('button', { name: 'Add account', exact: true });

  await accounts.getByRole('textbox', { name: 'Account name', exact: true }).fill(name);

  await accounts.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('MXN');

  await submit.click();

  return submit;
}

export async function createLedgerAccount(page: Page, name: string) {
  const submit = await submitLedgerAccount(page, name);
  const pending = submit.and(page.locator('[aria-disabled="true"]'));
  const status = page.locator('app-personal-accounts').getByRole('status');

  // Online saves keep the submit button pending until the backup finishes.
  await expect(pending.or(status.filter({ hasText: 'Account added.' })).first()).toBeVisible();

  await pending.waitFor({ state: 'detached' });

  await expect(status).toHaveText('Account added.');

  await personalTopic(page, 'accounts');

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

export async function holdVaultPull(page: Page) {
  let requestArrived!: () => void;
  let release!: () => void;

  const requested = new Promise<void>((resolve) => {
    requestArrived = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(
    '**/sync/pull',
    async (route) => {
      requestArrived();

      const response = await route.fetch();

      await held;

      await route.fulfill({ response });

      expect(response.ok(), `Vault pull returned HTTP ${response.status()}`).toBe(true);
    },
    { times: 1 },
  );

  return { requested, release };
}

function vaultLocation(page: Page) {
  const location = new URL(page.url());

  location.pathname = location.pathname.replace(/\/vault\/unlock$/, '/vault');

  return location;
}

export async function publishLedgerAccount(page: Page, name: string) {
  const vaultUrl = vaultLocation(page);
  const inVault = vaultUrl.pathname.endsWith('/vault');
  const vaultEntry = await page.evaluate(() => navigation.currentEntry!.index);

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

  expect(response.ok(), `Vault push returned HTTP ${response.status()}`).toBe(true);

  await expect(page.locator('app-personal-accounts').getByRole('status')).toHaveText('Account added.');

  await personalTopic(page, 'accounts');

  await expect(ledgerAccount(page, name)).toBeVisible();

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  if (!inVault) {
    return;
  }

  await completeVaultPull(page, async () => {
    // The first account takes a longer path than the next ones, so return to the recorded entry.
    await page.evaluate((entry) => history.go(entry - navigation.currentEntry!.index), vaultEntry);

    await expect(page).toHaveURL(vaultUrl.href);
  });

  await expect(openPersonal(page)).toBeVisible();
}

export async function expectLedgerAccount(page: Page, name: string, unlockOptions?: { timeout: number }) {
  const personal = openPersonal(page);

  await expect(personal).toBeVisible(unlockOptions);

  const vaultUrl = vaultLocation(page);
  const vaultEntry = await page.evaluate(() => navigation.currentEntry!.index);

  await personal.click();

  await expect(page).toHaveURL(/\/personal(?:[?#]|$)/);

  await personalTopic(page, 'accounts');

  await expect(ledgerAccount(page, name)).toBeVisible();

  // Accounts can be reached through its add screen while the list loads, so return to the recorded entry.
  await page.evaluate((entry) => history.go(entry - navigation.currentEntry!.index), vaultEntry);

  try {
    await expect(page).toHaveURL(vaultUrl.href);
  } catch (error) {
    await attachVaultReturnHistory(page).catch(() => undefined);

    throw error;
  }

  await expect(openPersonal(page)).toBeVisible();
}

export async function setupPersonalVault(page: Page, method: 'pin' | 'passkey', pin = '048261') {
  await expect(page).toHaveURL(
    (url) =>
      /^\/app\/(en|es)\/welcome$/.test(url.pathname) &&
      /^\/personal(?:[?#]|$)/.test(url.searchParams.get('returnTo') ?? ''),
  );

  // Use the direct vault setup screen when the test needs an empty ledger.
  const setup = new URL(page.url());

  setup.pathname = setup.pathname.replace(/\/welcome$/, '/vault');

  await page.goto(setup.href);

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  if (method === 'pin') {
    await page.getByRole('button', { name: /^Use a PIN$/ }).click();

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await page.getByLabel('Repeat your PIN', { exact: true }).fill(pin);

    await page.getByRole('button', { name: 'Create PIN', exact: true }).click();
  } else {
    await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();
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
