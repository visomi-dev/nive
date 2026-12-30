import type { Locator, Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  authClientHeaders,
  completeAuthRequest,
  expect,
  expireSession,
  password,
  signup,
  test,
  waitForRequestWindow,
} from './support/fixtures';
import { openPasswordSignIn } from './support/sign-in-providers';
import {
  addExpense,
  createHousehold,
  householdHome,
  householdPin,
  householdSettings,
  householdSync,
  interruptHouseholdPublish,
  joinHousehold,
  openHouseholdPollingWindow,
} from './support/household';
import {
  captureHousehold,
  captureSpanishHousehold,
  captureSpanishInvite,
  captureSpanishTopics,
  captureSpanishProfile,
  captureSpanishOffline,
  finalScreenshots,
} from './support/household-screenshots';
import { setupPersonalVault, vaultSync } from './support/ledger';

test.use({
  timezoneId: 'America/Mexico_City',
  viewport: { width: 390, height: 844 },
  reducedMotion: 'reduce',
  actionTimeout: 45_000,
  launchOptions: async ({ browserName }, use) => {
    // Chromium's native month input uses the document language with this feature enabled.
    const localizedControls = browserName === 'chromium' && process.env['HOUSEHOLD_SCREENSHOT_DIR'];

    await use({ args: localizedControls ? ['--enable-blink-features=LangAttributeAwareFormControlUI'] : [] });
  },
});

const householdTopicsTimeout = finalScreenshots ? 480_000 : 240_000;

async function expectReflow(page: Page, ...controls: Locator[]): Promise<void> {
  await page.setViewportSize({ width: 320, height: 844 });

  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });

  await expect(page.locator('html')).toHaveCSS('font-size', '32px');

  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

  for (const control of controls) {
    await expect(control).toBeVisible();
  }

  await page.evaluate(() => {
    document.documentElement.style.removeProperty('font-size');
  });

  await page.setViewportSize({ width: 390, height: 844 });
}

async function expectMemberActions(page: Page, roleLabel: string, removeLabel: string): Promise<void> {
  const role = page.getByRole('button', { name: roleLabel, exact: true });
  const remove = page.getByRole('button', { name: removeLabel, exact: true });

  await expectReflow(page, role, remove);

  const roleBox = await role.boundingBox();
  const removeBox = await remove.boundingBox();

  expect(roleBox).not.toBeNull();
  expect(removeBox).not.toBeNull();
  expect(removeBox!.x).toBe(roleBox!.x);
  expect(removeBox!.width).toBe(roleBox!.width);
  expect(removeBox!.y).toBe(roleBox!.y + roleBox!.height);
}

function recordVaultRequests(requests: Map<string, number>, peakPerMinute: number): void {
  if (process.env['HOUSEHOLD_REQUEST_COUNTS']) {
    process.stdout.write(`HOUSEHOLD_REQUESTS ${JSON.stringify({ ...Object.fromEntries(requests), peakPerMinute })}\n`);
  }
}

const runImmediately = (action: () => Promise<void>) => action();

test(
  'opens Household topics, keeps private IDs in fragments, and limits settings by role',
  { tag: ['@household'] },
  async ({ page, browser, baseURL }) => {
    test.setTimeout(householdTopicsTimeout);
    const recipient = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      const mateo = await recipient.newPage();
      const email = await signup(mateo);

      await signup(page);

      await page.goto('/app/en/personal');

      await setupPersonalVault(page, 'pin', '072461');

      await householdHome(page);

      await expect(page.getByRole('button', { name: 'Create Household', exact: true })).toBeVisible();

      await captureHousehold(page, 'no-household');

      await captureSpanishHousehold(page, 'no-household');

      await createHousehold(page, { name: 'Casa del Fresno', owner: 'Lucía' });

      await expect(page.getByRole('heading', { name: 'Casa del Fresno', level: 1 })).toBeVisible();

      await expect(page.getByRole('link', { name: 'Invite someone', exact: true })).toBeVisible();

      await expect(page.getByText('See what you spend together.')).toBeVisible();

      await captureHousehold(page, 'no-expenses');

      await captureSpanishHousehold(page, 'no-expenses');

      await householdSettings(page, 'Invitations');

      await expect(page.getByRole('heading', { name: 'Invitations', level: 1 })).toBeVisible();

      await captureHousehold(page, 'invitations');

      await householdHome(page);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await mateo.context().setExtraHTTPHeaders(authClientHeaders());

      await waitForRequestWindow(28);

      await joinHousehold(page, mateo, email, 'Mateo', captureSpanishInvite);

      const memberSettings = mateo.getByRole('link', { name: 'Settings', exact: true });

      await memberSettings.click();

      await expect(mateo.getByRole('link', { name: 'Household members', exact: true })).toBeVisible();

      await expect(mateo.getByRole('link', { name: 'Household backup', exact: true })).toBeVisible();

      await expect(
        mateo.getByRole('link', { name: /Invitations|Your name in the household|Delete Household/ }),
      ).toHaveCount(0);

      const add = page.getByRole('link', { name: 'Add expense', exact: true });

      await waitForRequestWindow(24);

      const save = page.getByRole('button', { name: 'Save transaction', exact: true });

      await add.click();

      await expect(page.getByRole('heading', { name: 'New expense', level: 1 })).toBeVisible();

      await captureHousehold(page, 'add');

      await page.getByRole('link', { name: 'Cancel', exact: true }).click();

      const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Mexico_City' }).slice(0, 7);

      for (const [description, amount, who, day] of [
        ['Agua y gas', '320', 'Lucía', '09'],
        ['Renta', '2500', 'Mateo', '15'],
        ['Despensa', '740', 'Lucía', '23'],
      ]) {
        await add.click();

        await page.getByLabel('Date', { exact: true }).fill(`${month}-${day}`);

        await page.getByLabel('Paid by').selectOption({ label: who });

        await page.getByLabel('Amount', { exact: true }).fill(amount);

        await page.getByLabel('Description', { exact: true }).fill(description);

        await save.click();

        await expect(save).toBeHidden(householdSync);

        await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);
      }

      await householdHome(page);

      await expect(page.locator('[data-household-spent]')).toHaveText('$3,560');

      await expect(page.locator('[data-household-paid]')).toHaveText(['$1,060', '$2,500']);

      await expect(page.getByRole('button', { name: 'Lock household vault', exact: true })).toHaveCount(0);

      const shortcuts = await page.locator('.household-shortcuts').getByRole('link').all();

      await expectReflow(page, ...shortcuts);

      await captureHousehold(page, 'summary');

      await page.getByRole('button', { name: 'Previous month', exact: true }).click();

      await expect(page.locator('[data-household-spent]')).toHaveText('$0');

      await page.getByRole('button', { name: 'Next month', exact: true }).click();

      await expect(page.locator('[data-household-spent]')).toHaveText('$3,560');

      await page.getByRole('link', { name: 'View all', exact: true }).click();

      const expenses = page.getByRole('region', { name: 'Expenses and contributions' });

      await expect(expenses.getByRole('listitem')).toHaveCount(3);

      const ink = await page.getByRole('heading', { level: 1 }).evaluate((heading) => getComputedStyle(heading).color);
      const rows = expenses.getByRole('listitem').getByRole('link');
      const days = expenses.getByRole('heading', { level: 2 });

      await expect(days).toHaveCount(3);

      const dayHeadings = await days.all();

      for (const day of dayHeadings) {
        await expect(day.locator('time')).not.toHaveCSS('color', ink);

        const date = await day.innerText();

        await expect(expenses.getByRole('region', { name: date }).getByRole('listitem')).toHaveCount(1);
      }

      await rows.last().hover();

      const items = await rows.all();

      for (const row of items) {
        await expect(row).toHaveCSS('color', ink);

        await expect(row.locator('strong.tabular-nums')).toHaveCSS('color', ink);

        await expect(row.locator('.workspace-entry-context')).not.toHaveCSS('color', ink);
      }

      await captureHousehold(page, 'list');

      await expenses.getByRole('link', { name: /Despensa/ }).click();

      const detail = new URL(page.url());

      expect(detail.pathname).toBe('/app/en/household/expenses/detail');
      expect(detail.search).toBe('');
      expect(detail.hash).toMatch(/^#expense-[a-f0-9-]{36}$/);

      await expect(page.getByRole('heading', { name: 'Expense', level: 1 })).toBeFocused();

      await expect(page.getByText('$740', { exact: true })).toBeVisible();

      await captureHousehold(page, 'detail');

      await page.getByRole('link', { name: 'Edit', exact: true }).click();

      await expect(page).toHaveURL(`/app/en/household/expenses/edit${detail.hash}`);

      await expect(page.getByLabel('Description', { exact: true })).toHaveValue('Despensa');

      await page.getByRole('link', { name: 'Cancel', exact: true }).click();

      await householdHome(page);

      await page.getByRole('link', { name: 'Settings', exact: true }).click();

      await expect(page.getByRole('heading', { name: 'Household settings', exact: true })).toBeVisible();

      await captureHousehold(page, 'settings');

      await page.getByRole('link', { name: 'Household members', exact: true }).click();

      await expect(page.getByRole('heading', { name: 'Household members', level: 1 })).toBeVisible();

      await expect(page.getByText('Mateo', { exact: true })).toBeVisible();

      await expectMemberActions(page, 'Appoint co-admin', 'Remove member');

      await captureHousehold(page, 'people');

      await page.getByRole('link', { name: 'Household settings', exact: true }).click();

      await page.getByRole('link', { name: 'Delete Household', exact: true }).click();

      await expect(page.getByRole('heading', { name: 'Delete this household?', level: 1 })).toBeVisible();

      await expect(page.getByText(/Copies already saved on devices may remain/)).toBeVisible();

      await captureHousehold(page, 'delete-confirmation');

      await page.getByRole('button', { name: 'Cancel', exact: true }).click();

      await expect(page.getByRole('heading', { name: 'Household settings', level: 1 })).toBeVisible(householdSync);

      await page.getByRole('link', { name: 'Household backup', exact: true }).click();

      await expect(page.getByRole('heading', { name: 'Household backup', level: 1 })).toBeVisible();

      await captureHousehold(page, 'backup');

      let releaseDiscovery!: () => void;
      const discovery = new Promise<void>((resolve) => {
        releaseDiscovery = resolve;
      });

      await page.route(
        '**/api/vault/workspaces*',
        async (route) => {
          await discovery;

          await route.continue();
        },
        { times: 1 },
      );

      try {
        await page.goto(detail.href, { waitUntil: 'domcontentloaded' });

        await expect(page.locator('[data-vault-return-waiting]')).toHaveCount(1);

        await expect(page.getByRole('button', { name: 'Create Household', exact: true })).toHaveCount(0);

        await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toHaveCount(0);
      } finally {
        releaseDiscovery();
      }

      const pin = page.getByLabel('Your PIN', { exact: true });

      await expect(page.getByRole('heading', { name: 'Welcome back', level: 1 })).toBeVisible();

      await expect(pin).toHaveCount(1);

      await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toHaveCount(0);

      await captureHousehold(page, 'locked');

      await pin.fill(householdPin);

      await expect(page.getByRole('heading', { name: 'Expense', level: 1 })).toBeVisible(householdSync);

      await expect(page).toHaveURL(detail.href);

      await expect(page.getByText('Despensa', { exact: true })).toBeVisible();

      await expectReflow(page, page.getByRole('link', { name: 'Edit', exact: true }));

      await page.context().setOffline(true);

      await expect(page.getByText('Connect to the internet to open your Household.')).toBeVisible();

      await expect(page.getByText('Despensa', { exact: true })).toHaveCount(0);

      await captureHousehold(page, 'attention-offline');

      await page.context().setOffline(false);

      await page.emulateMedia({ colorScheme: 'dark' });

      // Use a separate synthetic connection for the second document's sign-in checks.
      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await page.goto(detail.href.replace('/en/', '/es/'));

      await page.getByLabel('Tu PIN', { exact: true }).fill(householdPin);

      await expect(page.getByRole('heading', { name: 'Gasto', level: 1 })).toBeVisible(householdSync);

      await expectReflow(page, page.getByRole('link', { name: 'Editar', exact: true }));

      await page.emulateMedia({ colorScheme: 'light' });

      await captureHousehold(page, 'detail', 'es');

      await captureSpanishTopics(page);

      await page.getByRole('navigation').getByRole('link', { name: 'Hogar', exact: true }).click();

      await expect(page.getByRole('heading', { name: 'Casa del Fresno', level: 1 })).toBeVisible();

      await captureHousehold(page, 'summary', 'es');

      await page.emulateMedia({ colorScheme: 'light' });

      await page.getByRole('link', { name: 'Ver todos', exact: true }).click();

      await expect(page.getByRole('heading', { name: 'Gastos y aportaciones', level: 1 })).toBeVisible();

      await captureHousehold(page, 'list', 'es');

      const settings = page.getByRole('link', { name: /^(Ajustes|Ajustes del hogar)$/ });

      await page.getByRole('main').getByRole('link', { name: 'Hogar', exact: true }).click();

      await settings.click();

      await expect(page.getByRole('heading', { name: 'Ajustes del hogar', level: 1 })).toBeVisible();

      await expect(page.getByRole('link', { name: 'Tu nombre en el hogar', exact: true })).toBeVisible();

      await captureHousehold(page, 'settings', 'es');

      await captureSpanishProfile(page, settings);

      await page.getByRole('link', { name: 'Integrantes del hogar', exact: true }).click();

      await expect(page.getByText('Mateo', { exact: true })).toBeVisible();

      await expectMemberActions(page, 'Nombrar coadministrador', 'Quitar integrante');

      await captureHousehold(page, 'people', 'es');

      await settings.click();

      await page.getByRole('link', { name: 'Invitaciones', exact: true }).click();

      await expect(page.getByRole('button', { name: 'Crear invitación', exact: true })).toBeVisible();

      await captureHousehold(page, 'invitations', 'es');

      await settings.click();

      await page.getByRole('link', { name: 'Respaldo del hogar', exact: true }).click();

      await expect(page.getByRole('button', { name: 'Configurar el respaldo del hogar', exact: true })).toBeVisible();

      await captureHousehold(page, 'backup', 'es');

      await settings.click();

      await page.getByRole('link', { name: 'Eliminar el hogar', exact: true }).click();

      await expect(page.getByRole('heading', { name: '¿Eliminar este hogar?', level: 1 })).toBeVisible();

      await captureHousehold(page, 'delete-confirmation', 'es');

      await captureSpanishOffline(page);
    } finally {
      await recipient.close();
    }
  },
);

test('keeps the reconciled Household writer while moving between topics', { tag: ['@household'] }, async ({ page }) => {
  test.setTimeout(180_000);

  await signup(page);

  await page.clock.install();

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', '072461');

  await householdHome(page);

  await createHousehold(page, { name: 'Casa del Fresno', owner: 'Lucía' });

  await addExpense(page, 'Despensa de prueba');

  await page.getByRole('navigation').getByRole('link', { name: 'Personal', exact: true }).click();

  await expect(page).toHaveURL('/app/en/personal');

  await expect(page.getByRole('heading', { level: 1 })).toBeVisible(householdSync);

  await waitForRequestWindow();

  const requests = new Map<string, number>();
  const minute: number[] = [];
  let step = 'open';
  let uploads = 0;
  let peakPerMinute = 0;
  let runStep = runImmediately;

  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;

    if (!pathname.startsWith('/api/vault/')) {
      return;
    }

    requests.set(step, (requests.get(step) ?? 0) + 1);
    uploads += Number(pathname.endsWith('/sync/push'));
    const now = performance.now();

    while (minute.length && now - minute[0] >= 60_000) {
      minute.shift();
    }

    minute.push(now);
    peakPerMinute = Math.max(peakPerMinute, minute.length);
  });

  const measure = async (label: string, action: () => Promise<void>) => {
    step = label;
    requests.set(label, 0);

    await runStep(action);
  };

  const home = page.getByRole('heading', { name: 'Casa del Fresno', exact: true });
  const list = page.getByRole('heading', { name: 'Expenses and contributions', exact: true });
  const settings = page.getByRole('link', { name: /^(Settings|Household settings)$/ });
  const settingsHeading = page.getByRole('heading', { name: 'Household settings', exact: true });

  await measure('open', async () => {
    await householdHome(page);

    await expect(home).toBeVisible(householdSync);

    await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

    const runDuringPause = await openHouseholdPollingWindow(page);

    runStep = runDuringPause;
  });

  await measure('view all', async () => {
    await page.getByRole('link', { name: 'View all', exact: true }).click();

    await expect(list).toBeVisible();
  });

  await measure('detail', async () => {
    await page.getByRole('link', { name: /Despensa de prueba/ }).click();

    await expect(page.getByRole('heading', { name: 'Expense', exact: true })).toBeVisible();
  });

  await measure('edit', async () => {
    await page.getByRole('link', { name: 'Edit', exact: true }).click();

    await expect(page.getByLabel('Description', { exact: true })).toHaveValue('Despensa de prueba');
  });

  await measure('cancel', async () => {
    await page.getByRole('link', { name: 'Cancel', exact: true }).click();

    await expect(list).toBeVisible();
  });

  await measure('add', async () => {
    await page.getByRole('link', { name: 'Add expense', exact: true }).click();

    await page.getByLabel('Amount', { exact: true }).fill('125');

    await page.getByLabel('Description', { exact: true }).fill('Fruta de prueba');
  });

  await measure('save', async () => {
    const back = page.getByRole('link', { name: 'Expenses and contributions', exact: true });
    const backPosition = () =>
      back.evaluate((link) => {
        const pane = link.closest<HTMLElement>('main[data-slot="page-scroll"]')!;

        return link.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
      });
    const before = await backPosition();
    let releaseUpload!: () => void;
    const upload = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });

    await page.route(
      '**/sync/push',
      async (route) => {
        await upload;

        await route.continue();
      },
      { times: 1 },
    );

    try {
      await page.getByRole('button', { name: 'Save transaction', exact: true }).click();

      await expect(vaultSync(page)).toHaveText('Syncing your data…', householdSync);

      await expect.poll(backPosition).toBe(before);
    } finally {
      releaseUpload();
    }

    await expect(page.getByRole('link', { name: /Fruta de prueba/ })).toBeVisible(householdSync);

    await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);
  });

  await measure('back to Household', async () => {
    await page.getByRole('main').getByRole('link', { name: 'Household', exact: true }).click();

    await expect(home).toBeVisible();
  });

  await measure('settings', async () => {
    await settings.click();

    await expect(settingsHeading).toBeVisible();
  });

  await measure('people', async () => {
    await page.getByRole('link', { name: 'Household members', exact: true }).click();

    await expect(page.getByText('Lucía', { exact: true })).toBeVisible();
  });

  await measure('back to settings', async () => {
    await settings.click();

    await expect(settingsHeading).toBeVisible();
  });

  recordVaultRequests(requests, peakPerMinute);

  expect(uploads).toBe(1);
  expect(peakPerMinute).toBeLessThanOrEqual(60);
  expect([...requests].filter(([action, count]) => action !== 'open' && action !== 'save' && count > 0)).toEqual([]);
});

test(
  'keeps pending changes and the confirmation visible when deletion fails',
  { tag: ['@household'] },
  async ({ page }) => {
    test.setTimeout(120_000);

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', '072461');

    await householdHome(page);

    await createHousehold(page, { name: 'Casa del Fresno', owner: 'Lucía' });

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    const amount = page.getByLabel('Amount', { exact: true });
    const description = page.getByLabel('Description', { exact: true });
    const expense = page.getByRole('link', { name: /Mercado pendiente/ });

    await page.getByRole('link', { name: 'Add expense', exact: true }).click();

    await amount.fill('42.50');

    await description.fill('Mercado pendiente');

    const retry = await interruptHouseholdPublish(page, () =>
      page.getByRole('button', { name: 'Save transaction', exact: true }).click(),
    );

    await expect(amount).toHaveValue('42.50');

    await expect(description).toHaveValue('Mercado pendiente');

    await expect(page.getByText('Waiting for the household backup.', { exact: true })).toBeVisible(householdSync);

    await householdHome(page);

    await expect(expense).toHaveCount(0);

    await page.getByRole('link', { name: 'Settings', exact: true }).click();

    await page.getByRole('link', { name: 'Delete Household', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Delete this household?', level: 1 })).toBeVisible();

    await expect(page.getByText(/permanently deletes shared transactions and their cloud backup/)).toBeVisible();

    await expect(page.getByText(/also lose the household changes that haven’t synced/)).toBeVisible();

    let attempts = 0;

    await page.route('**/api/vault/workspaces/*/*', async (route) => {
      const request = route.request();

      if (request.method() !== 'DELETE') {
        await route.continue();

        return;
      }

      attempts += 1;
      const scopeId = new URL(request.url()).pathname.split('/').at(-1);

      expect(request.postDataJSON()).toEqual({ confirmScopeId: scopeId });

      await route.fulfill({ status: 503, json: { error: 'unavailable' } });
    });

    expect(attempts).toBe(0);

    await page.getByRole('button', { name: 'Delete Household', exact: true }).click();

    await expect(
      page.getByRole('alert').filter({ hasText: 'We couldn’t delete this household. Try again.' }),
    ).toBeVisible();

    expect(attempts).toBe(1);

    await expect(page).toHaveURL('/app/en/household/settings/delete');

    await expect(page.getByText(/also lose the household changes that haven’t synced/)).toBeVisible();

    await expect(page.getByRole('button', { name: 'Delete Household', exact: true })).toBeEnabled();

    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    await householdHome(page);

    await expect(expense).toHaveCount(0);

    await retry();

    await expect(expense).toHaveCount(1);

    await expect(expense).toContainText('42.50');
  },
);

test(
  'restores an expired Household entry link without sending its fragment',
  { tag: ['@household'] },
  async ({ page }) => {
    test.setTimeout(120_000);

    const email = await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', '072461');

    await householdHome(page);

    await createHousehold(page, { name: 'Casa del Fresno', owner: 'Lucía' });

    await addExpense(page, 'Fruta del mercado');

    await page.getByRole('link', { name: /Fruta del mercado/ }).click();

    const detail = new URL(page.url());
    const entryId = detail.hash.slice('#expense-'.length);
    const requests: string[] = [];

    expect(detail.pathname).toBe('/app/en/household/expenses/detail');
    expect(entryId).toMatch(/^[a-f0-9-]{36}$/);

    page.on('request', (request) => requests.push(request.url()));

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    await expireSession(email);

    await page.reload();

    await openPasswordSignIn(page);

    const signIn = new URL(page.url());

    expect(signIn.searchParams.get('returnTo')).toBe('/household/expenses/detail');
    expect(signIn.href).not.toContain(entryId);

    await page.getByLabel('Email address', { exact: true }).fill(email);

    await page.getByLabel('Password', { exact: true }).fill(password);

    await completeAuthRequest(page, 'password/sign-in', () =>
      page.getByRole('button', { name: 'Sign in', exact: true }).click(),
    );

    await expect(page.getByRole('heading', { name: 'Confirm your sign-in', exact: true })).toBeVisible();

    const code = await readMailCode(email);

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    await expect(page).toHaveURL(detail.href, householdSync);

    await expect(page.getByRole('button', { name: 'Create Household', exact: true })).toHaveCount(0);

    await page.getByLabel('Your PIN', { exact: true }).fill(householdPin);

    await expect(page.getByText('Fruta del mercado', { exact: true })).toBeVisible(householdSync);

    expect(requests.some((request) => request.includes(entryId))).toBe(false);
  },
);
