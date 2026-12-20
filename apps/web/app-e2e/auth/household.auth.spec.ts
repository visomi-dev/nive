import { expect, saveRecoveryKey, signup, test, waitForRequestWindow } from './support/fixtures';
import { createLedgerAccount, vaultSync } from './support/ledger';

test.use({ timezoneId: 'UTC', reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });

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

    await navigate('Household');

    await expect(page).toHaveURL('/en/welcome?returnTo=%2Fhousehold');

    await expect(page.getByRole('heading', { name: 'Create your vault', exact: true })).toBeFocused();

    await expect(page.getByText('Step 2 of 4', { exact: true })).toBeVisible();

    const setUpPin = async (pin: string) => {
      await page.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

      await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

      await page.getByLabel('Confirm your new PIN', { exact: true }).fill(pin);

      await page.getByRole('button', { name: 'Set up with PIN' }).click();

      await saveRecoveryKey(page);
    };

    await setUpPin(personalPin);

    await expect(page.getByRole('heading', { name: 'Create your household', exact: true })).toBeFocused();

    await expect(page.getByText('Step 3 of 4', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Create household vault' }).click();

    await setUpPin(familyPin);

    await page.getByLabel('Household name', { exact: true }).fill(household);

    await page.getByLabel('Display name', { exact: true }).fill('Synthetic owner');

    await page.getByLabel('Household currency').selectOption('MXN');

    await page.getByRole('button', { name: 'Save household details' }).click();

    await expect(page.getByRole('heading', { name: 'Invite members', exact: true })).toBeFocused();

    await expect(page.getByText('Step 4 of 4', { exact: true })).toBeVisible();

    await expect(page.getByRole('button', { name: 'Create invitation', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Back', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Create your household', exact: true })).toBeFocused();

    await page.getByRole('button', { name: 'Continue', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Invite members', exact: true })).toBeFocused();

    await page.getByRole('button', { name: 'Skip for now', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Your household is ready', exact: true })).toBeFocused();

    await page.getByRole('button', { name: 'Open Household', exact: true }).click();

    await expect(page).toHaveURL('/en/household');

    await expect(page.getByRole('heading', { name: 'Monthly totals' })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Vault synced');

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

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await page.getByRole('button', { name: 'Add contribution' }).click();

    await page.getByLabel('Amount', { exact: true }).fill('35');

    await page.getByLabel('Note (optional)', { exact: true }).fill(contribution);

    await page.getByRole('button', { name: 'Save transaction' }).click();

    await expect(page.getByText(contribution, { exact: false })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await page.reload();

    await page.getByLabel('Local unlock PIN', { exact: true }).fill(familyPin);

    await expect(page.getByText(expense, { exact: false })).toBeVisible();

    await expect(page.getByText(contribution, { exact: false })).toBeVisible();

    await expect(page.getByRole('heading', { name: household, exact: true })).toBeVisible();

    const totals = page.getByRole('region', { name: 'Monthly totals' });

    await expect(totals.locator('dd')).toHaveText(['MXN 16.25', 'MXN 35.00', 'MXN 16.25', 'MXN 35.00']);

    await waitForRequestWindow();

    await navigate('Personal');

    await page.getByLabel('Local unlock PIN', { exact: true }).fill(personalPin);

    await page.getByRole('button', { name: 'Open with PIN', exact: true }).click();

    await expect(page.getByText(expense, { exact: false })).toHaveCount(0);

    await expect(page.getByText(contribution, { exact: false })).toHaveCount(0);

    await createLedgerAccount(page, account);

    await expect(vaultSync(page)).toHaveText('Vault synced');

    const movements = page.getByRole('region', { name: 'Movements' });

    await movements.getByLabel('Movement type', { exact: true }).first().selectOption('expense');

    await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${account} (MXN)` });

    await movements.getByLabel('Date', { exact: true }).fill(new Date().toISOString().slice(0, 10));

    await movements.getByLabel('Amount', { exact: true }).fill('8');

    await movements.getByLabel('Note', { exact: true }).fill(movement);

    await movements.getByRole('button', { name: 'Save movement' }).click();

    await expect(movements.getByRole('list', { name: 'Movement list' }).getByText(movement)).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Vault synced');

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

    await expect(page.getByRole('region', { name: 'Accounts and balances' })).toHaveCount(0);

    await expect(page.getByRole('region', { name: 'Movements' })).toHaveCount(0);

    await page.context().setOffline(true);

    try {
      await expect(page.getByText('Connect to the internet to open your household vault.')).toBeVisible();

      await expect(page.getByText(expense, { exact: false })).toHaveCount(0);
    } finally {
      // The offline scenario deliberately locks the vault. Reserve a fresh budget for that explicit PIN unlock.
      await waitForRequestWindow();

      await page.context().setOffline(false);
    }

    await page.getByLabel('Local unlock PIN', { exact: true }).fill(familyPin);

    await expect(page.getByText(expense, { exact: false })).toBeVisible({ timeout: recoveryTimeout });

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await navigate('Personal');

    await expect(page.getByLabel('Local unlock PIN', { exact: true })).toHaveCount(0);

    await expect(movements.getByRole('list', { name: 'Movement list' }).getByText(movement)).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Vault synced');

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

    await expect(vaultSync(page)).toHaveText('Syncing Vault…');

    await expect(page.getByLabel('Local unlock PIN', { exact: true })).toHaveCount(0);

    await expect(page.getByText(expense, { exact: false })).toBeVisible({ timeout: recoveryTimeout });

    await expect(vaultSync(page)).toHaveText('Vault synced');

    const pin = await pinObserver.jsonValue();

    expect(pin.shown).toBe(false);
  },
);
