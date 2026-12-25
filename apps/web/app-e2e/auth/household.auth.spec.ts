import { mkdir, writeFile } from 'node:fs/promises';

import type { Page } from '@playwright/test';

import { expect, saveRecoveryWords, signup, test, waitForRequestWindow } from './support/fixtures';
import { beginMovement, createLedgerAccount, personalTopic, setLedgerDay, vaultSync } from './support/ledger';
import { button, completeGuidedPinSetup, heading, householdQuestion, radio, startHandoff } from './support/welcome';

test.use({ timezoneId: 'UTC', reducedMotion: 'reduce', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });

async function screenshot(page: Page, name: string): Promise<void> {
  const directory = process.env['HOUSEHOLD_SCREENSHOT_DIR'];

  if (!(directory && test.info().project.name === 'auth-chromium')) {
    return;
  }

  await page.evaluate(() => document.fonts.ready);

  await page.screenshot({ path: `${directory}/${name}.png`, fullPage: true, animations: 'disabled' });
}

test(
  'starts with Household onboarding and keeps both ledgers separate',
  { tag: ['@household', '@personal'] },
  async ({ page }) => {
    test.setTimeout(180_000);
    const expense = 'Synthetic shared groceries';
    const contribution = 'Synthetic household transfer';
    const account = 'Synthetic personal cash';
    const movement = 'Synthetic personal purchase';
    const household = 'Synthetic shared home';
    const familyPin = '048261';
    const personalPin = '072461';
    const recoveryTimeout = 70_000;

    const navigate = (name: string) =>
      page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name, exact: true }).click();

    await signup(page);

    await page.goto('/en/household');

    await expect(page).toHaveURL('/en/welcome?returnTo=%2Fhousehold');

    await expect(page.getByRole('heading', { name: 'Create your vault', exact: true })).toBeFocused();

    await expect(page.getByText('Step 1 of 3', { exact: true })).toBeVisible();

    const setUpPin = async (pin: string) => {
      await page.getByRole('button', { name: /^Use a PIN$/ }).click();

      await page.getByLabel('Your PIN', { exact: true }).fill(pin);

      await page.getByLabel('Repeat your PIN', { exact: true }).fill(pin);

      await page.getByRole('button', { name: 'Create PIN' }).click();
    };

    await setUpPin(personalPin);

    await saveRecoveryWords(page);

    await expect(heading(page, householdQuestion)).toBeFocused();

    await expect(radio(page, 'Yes')).toBeChecked();

    await button(page, 'Set up your household').click();

    await expect(page.getByRole('heading', { name: 'Create your household', exact: true })).toBeFocused();

    await expect(page.getByText('Household · step 1 of 2', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Create Household' }).click();

    await setUpPin(familyPin);

    await page.getByLabel('Household name', { exact: true }).fill(household);

    await page.getByLabel('Display name', { exact: true }).fill('Synthetic owner');

    await page.getByLabel('Household currency').selectOption('MXN');

    await page.getByRole('button', { name: 'Save household details' }).click();

    await expect(page.getByRole('heading', { name: 'Invite members', exact: true })).toBeFocused();

    await expect(page.getByText('Household · step 2 of 2', { exact: true })).toBeVisible();

    await expect(page.getByRole('button', { name: 'Create invitation', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Back', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Create your household', exact: true })).toBeFocused();

    await button(page, 'Review invitations').click();

    await expect(page.getByRole('heading', { name: 'Invite members', exact: true })).toBeFocused();

    await page.getByRole('button', { name: 'Skip invitations', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Your household is ready', exact: true })).toBeFocused();

    await page.getByRole('button', { name: 'Open Household', exact: true }).click();

    await expect(page).toHaveURL('/en/household');

    await expect(page.getByRole('heading', { name: 'Monthly totals' })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const actions = page.getByRole('heading', { name: household, exact: true }).locator('..');
    const addExpense = actions.getByRole('button', { name: 'Add expense', exact: true });

    await expect(actions.getByRole('button', { name: 'Add contribution', exact: true })).toBeVisible();

    await addExpense.press('Enter');

    await expect(page.getByLabel('Date', { exact: true })).toBeFocused();

    await page.getByRole('button', { name: 'Cancel', exact: true }).press('Enter');

    await expect(page.getByRole('heading', { name: 'New expense' })).toHaveCount(0);

    await addExpense.press('Enter');

    await expect(page.getByLabel('Date', { exact: true })).toBeFocused();

    await expect(page.getByLabel('Paid by')).toHaveValue(/^[0-9a-f-]{36}$/);

    await page.getByLabel('Amount', { exact: true }).fill('16.25');

    await page.getByLabel('Description', { exact: true }).fill(expense);

    await page.getByRole('button', { name: 'Save transaction' }).press('Enter');

    await expect(page.getByText(expense, { exact: false })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.getByRole('button', { name: 'Add contribution' }).click();

    await page.getByLabel('Amount', { exact: true }).fill('35');

    await page.getByLabel('Note (optional)', { exact: true }).fill(contribution);

    await page.getByRole('button', { name: 'Save transaction' }).click();

    await expect(page.getByText(contribution, { exact: false })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.reload();

    await page.getByLabel('Your PIN', { exact: true }).fill(familyPin);

    await expect(page.getByText(expense, { exact: false })).toBeVisible({ timeout: 20_000 });

    await expect(page.getByText(contribution, { exact: false })).toBeVisible();

    await expect(page.getByRole('heading', { name: household, exact: true })).toBeVisible();

    const totals = page.getByRole('region', { name: 'Monthly totals' });

    await expect(totals.locator('dd')).toHaveText(['MXN 16.25', 'MXN 35.00', 'MXN 16.25', 'MXN 35.00']);

    await waitForRequestWindow();

    await navigate('Personal');

    const returnScreen = page.getByRole('region', { name: 'Welcome back', exact: true });

    await expect(heading(page, 'Welcome back')).toBeVisible();

    const personalUnlock = page.getByLabel('Your PIN', { exact: true });

    await expect(personalUnlock).toHaveCount(1);

    await personalUnlock.fill(personalPin);

    await expect(returnScreen).toHaveCount(0);

    await expect(page.getByText(expense, { exact: false })).toHaveCount(0);

    await expect(page.getByText(contribution, { exact: false })).toHaveCount(0);

    await createLedgerAccount(page, account);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const movements = page.locator('app-personal-movements');

    await beginMovement(page, 'Expense');

    await movements.getByText('Change note, account or date', { exact: true }).click();

    await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${account} (MXN)` });

    await movements.getByLabel('Date', { exact: true }).fill(new Date().toISOString().slice(0, 10));

    await movements.getByLabel('Amount', { exact: true }).fill('8');

    await movements.getByLabel('Note', { exact: true }).fill(movement);

    await movements.getByRole('button', { name: 'Save movement' }).click();

    await personalTopic(page, 'movements');

    await expect(movements.getByRole('list', { name: 'Movement list' }).getByText(movement)).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const directory = await page.request.get('/api/vault/workspaces');

    expect(directory.ok()).toBe(true);
    const result: unknown = await directory.json();
    const { items } = result as {
      items: { kind: string; tenantId: string; scopeId: string; objectId: string }[];
    };
    const family = items.find(({ kind }) => kind === 'family')!;
    const personal = items.find(({ kind }) => kind === 'personal')!;

    expect(family.tenantId).not.toBe(personal.tenantId);
    expect(family.scopeId).not.toBe(personal.scopeId);
    expect(family.objectId).toBe('7fbff843-c5bc-41bd-9800-74f8659ed99e');
    expect(personal.objectId).toBe('8d1d93a7-0c32-4cea-9e21-729ba9e87cc1');

    await navigate('Household');

    await expect(page.getByText(expense, { exact: false })).toBeVisible({ timeout: recoveryTimeout });

    await expect(page.getByText(account, { exact: false })).toHaveCount(0);

    await expect(page.getByText(movement, { exact: false })).toHaveCount(0);

    await expect(page.getByRole('region', { name: 'Accounts', exact: true })).toHaveCount(0);

    await expect(page.getByRole('region', { name: 'Movements' })).toHaveCount(0);

    await page.context().setOffline(true);

    try {
      await expect(page.getByText('Connect to the internet to open your Household.')).toBeVisible();

      await expect(page.getByText(expense, { exact: false })).toHaveCount(0);
    } finally {
      // The offline scenario deliberately locks the vault. Reserve a fresh budget for that explicit PIN unlock.
      await waitForRequestWindow();

      await page.context().setOffline(false);
    }

    await page.getByLabel('Your PIN', { exact: true }).fill(familyPin);

    await expect(page.getByText(expense, { exact: false })).toBeVisible({ timeout: recoveryTimeout });

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await navigate('Personal');

    await expect(page.getByLabel('Your PIN', { exact: true })).toHaveCount(0);

    await personalTopic(page, 'movements');

    await expect(movements.getByRole('list', { name: 'Movement list' }).getByText(movement)).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const membership = '**/api/vault/tenants/*/scopes/*/domains/private-resources/devices';

    await page.route(
      membership,
      async (route) => {
        // Use the browser context's synthetic address and session for the real Vault limit.
        const status = await page.evaluate(async () => {
          for (let request = 0; request <= 60; request++) {
            const response = await fetch('/api/vault/workspaces', { cache: 'no-store' });

            if (!response.ok) {
              return response.status;
            }
          }

          return 200;
        });

        expect(status).toBe(429);

        await route.continue();
      },
      { times: 1 },
    );

    // Catch even a PIN form that appears and disappears between assertions.
    const pinObserver = await page.evaluateHandle(() => {
      const state = { shown: false };
      const observer = new MutationObserver(() => {
        state.shown ||= document.querySelector('#vault-pin') !== null;
      });

      observer.observe(document.body, { childList: true, subtree: true });

      return state;
    });
    const limited = page.waitForResponse(
      (response) => response.url().endsWith('/domains/private-resources/devices') && response.status() === 429,
    );

    await navigate('Household');

    const response = await limited;

    expect(response.headers()['retry-after']).toBe('60');

    await expect(vaultSync(page)).toHaveText('Syncing your data…');

    await expect(page.getByLabel('Your PIN', { exact: true })).toHaveCount(0);

    await expect(page.getByText(expense, { exact: false })).toBeVisible({ timeout: recoveryTimeout });

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const pin = await pinObserver.jsonValue();

    expect(pin.shown).toBe(false);
  },
);

test(
  'brings selected expenses into Household and updates personal spending',
  { tag: ['@household', '@personal', '@welcome'] },
  async ({ page }) => {
    test.setTimeout(180_000);
    const expense = 'Synthetic groceries';
    const contribution = 'Synthetic joint deposit';
    const later = 'Synthetic extra deposit';

    await startHandoff(page);

    await setLedgerDay(page, '2026-12-14');

    await expect(heading(page, 'What do you want to tackle first?')).toBeFocused();

    await expect(page.getByRole('group', { name: 'What do you want to tackle first?' }).getByRole('radio')).toHaveCount(
      3,
    );

    await screenshot(page, '01-goals');

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    await radio(page, 'Upload my bank statement').check();

    await button(page, 'Continue').click();

    await completeGuidedPinSetup(page);

    const importer = page.locator('app-local-import');
    const review = page.locator('app-import-review');

    const file = test.info().outputPath('synthetic-household.csv');

    await mkdir(test.info().outputDir, { recursive: true });

    await writeFile(
      file,
      [
        'memo,value,day,type,code,ref',
        `${expense},24.50,2026-12-14,expense,MXN,ONE`,
        `${contribution},2,2026-12-14,expense,MXN,TWO`,
        `${later},8,2026-12-14,expense,MXN,THREE`,
      ].join('\n'),
    );

    await expect(heading(page, 'Import movements')).toBeFocused();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await importer.getByLabel('Local file', { exact: true }).setInputFiles(file);

    await expect(importer.getByRole('combobox', { name: 'Note', exact: true })).toBeVisible();

    for (const [name, value] of Object.entries({
      Note: '0',
      Amount: '1',
      Date: '2',
      'Movement type': '3',
      Currency: '4',
      Reference: '5',
    })) {
      await importer.getByRole('combobox', { name, exact: true }).selectOption(value);
    }

    await button(page, 'Review assigned rows').click();

    await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption('new');

    await review.getByRole('textbox', { name: 'Account name', exact: true }).fill('Synthetic checking');

    await review.getByRole('combobox', { name: 'Currency', exact: true }).first().selectOption('MXN');

    await review.getByRole('textbox', { name: 'Opening amount', exact: true }).fill('100');

    const categories = await review.getByRole('textbox', { name: 'Budget category' }).all();

    for (const category of categories) {
      await category.fill('My spending');
    }

    await button(page, 'Review exact values').click();

    await button(page, 'Approve and save import').click();

    await expect(heading(page, 'How much do you want to spend each month?')).toBeFocused();

    await button(page, 'Continue').click();

    await expect(heading(page, householdQuestion)).toBeFocused();

    await screenshot(page, '02-household-question');

    await radio(page, 'Yes').check();

    await expect(page.getByText('Step 8 of 8', { exact: true })).toBeVisible();

    await button(page, 'Set up your household').click();

    await expect(heading(page, 'Create your household')).toBeFocused();

    await expect(page.getByText('Household · step 1 of 3', { exact: true })).toBeVisible();

    await button(page, 'Create Household').click();

    await completeGuidedPinSetup(page, { saveWords: false });

    await page.getByLabel('Household name', { exact: true }).fill('Synthetic shared home');

    await page.getByLabel('Display name', { exact: true }).fill('Synthetic owner');

    await page.getByLabel('Household currency').selectOption('MXN');

    await button(page, 'Save household details').click();

    await expect(heading(page, 'Invite members')).toBeFocused();

    await expect(page.getByText('Household · step 2 of 3', { exact: true })).toBeVisible();

    await button(page, 'Skip invitations').click();

    const bring = page.locator('app-household-copy-form');

    await expect(heading(page, 'Bring expenses to your household')).toBeFocused();

    await expect(page.getByText('Household · step 3 of 3', { exact: true })).toBeVisible();

    await expect(bring.getByRole('checkbox')).toHaveCount(3);

    await expect(bring.getByRole('checkbox', { checked: true })).toHaveCount(0);

    await screenshot(page, '03-bring-expenses');

    await bring.getByRole('checkbox', { name: /Synthetic groceries · Dec 14, 2026 · MXN 24.50/ }).check();

    const transferRow = bring.getByRole('listitem').filter({ hasText: contribution });

    await transferRow.getByRole('checkbox').check();

    await transferRow.getByRole('combobox', { name: 'Share as' }).selectOption('contribution');

    await button(page, 'Bring expenses to household').click();

    await expect(heading(page, 'Your household is ready')).toBeFocused({ timeout: 20_000 });

    await screenshot(page, '04-done');

    await button(page, 'Open Household').click();

    const totals = page.getByRole('region', { name: 'Monthly totals' });

    await expect(totals.locator('dd')).toHaveText(['MXN 24.50', 'MXN 2.00', 'MXN 24.50', 'MXN 2.00']);

    await expect(page.getByText(`Expense · ${expense}`, { exact: true })).toBeVisible();

    await expect(page.getByText(`Contribution · ${contribution}`, { exact: true })).toBeVisible();

    await expect(page.getByText(later, { exact: false })).toHaveCount(0);

    const nav = page.getByRole('navigation', { name: 'Primary navigation' });

    await nav.getByRole('link', { name: 'Personal', exact: true }).click();

    await personalTopic(page, 'movements');

    const movements = page.getByRole('list', { name: 'Movement list' });
    const row = (note: string) => movements.getByRole('listitem').filter({ hasText: note });

    const personal = page.locator('app-personal-movements');

    await row(contribution).getByRole('link').click();

    await expect(personal).toContainText('Transfer');

    await expect(personal).toContainText('Already in your household');

    await personalTopic(page, 'movements');

    await row(expense).getByRole('link').click();

    await expect(personal).toContainText('Expense');

    await expect(personal.getByRole('button', { name: 'Share with household' })).toHaveCount(0);

    await personalTopic(page, 'movements');

    await row(later).getByRole('link').click();

    await expect(personal.getByRole('button', { name: 'Share with household' })).toBeEnabled();

    await personalTopic(page, 'movements');

    await personal.getByText('Filter', { exact: true }).click();

    await personal.locator('app-movement-filters').getByLabel('Movement type', { exact: true }).selectOption('expense');

    await expect(row(contribution)).toHaveCount(0);

    await personalTopic(page, 'accounts');

    const accounts = page.locator('app-personal-accounts');

    await accounts.getByText('Balance breakdown', { exact: true }).click();

    const breakdown = accounts
      .locator('details')
      .getByRole('listitem')
      .filter({
        has: heading(page, 'Synthetic checking'),
      });

    await expect(breakdown.getByText('Ending balance', { exact: true }).locator('..').locator('dd')).toHaveText(
      /65\.50/,
    );

    await expect(
      breakdown.getByText('From matching movements', { exact: true }).locator('..').locator('dd'),
    ).toHaveText(/-.*32\.50/);
  },
);
