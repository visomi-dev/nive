import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { moreOptionsTrigger, openMoreOptions } from './support/more-options';
import { expectStackedActions } from './support/action-layout';
import {
  authClientHeaders,
  completeAuthRequest,
  expect,
  expireSession,
  password,
  signup,
  test,
} from './support/fixtures';
import { openPasswordSignIn } from './support/sign-in-providers';
import { beginMovement, lockPersonalVault, personalTopic, setupPersonalVault, vaultSync } from './support/ledger';

async function addAccount(page: Page, name: string, opening: string) {
  await personalTopic(page, 'accounts');

  await page.getByRole('link', { name: 'Add account', exact: true }).click();

  const accounts = page.locator('app-personal-accounts');
  const nameField = accounts.getByLabel('Account name', { exact: true });
  const openingField = accounts.getByLabel('Opening amount', { exact: true });

  await nameField.fill(name);

  await openingField.fill(opening);

  await accounts.getByRole('button', { name: 'Add account' }).click();

  await expect(accounts.getByRole('status')).toHaveText('Account added.');

  await expect(nameField).toHaveValue('');

  await expect(openingField).toHaveValue('');

  await expect(accounts.getByLabel('Currency', { exact: true })).toHaveValue('MXN');

  await expect(nameField).toBeFocused();

  await personalTopic(page, 'accounts');

  await expect(accounts.getByRole('listitem').filter({ hasText: name })).toBeVisible();
}

function localToday(): string {
  const today = new Date();

  return [today.getFullYear(), today.getMonth() + 1, today.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
}

test('manages accounts and reconciles manual movements in a PIN vault', { tag: '@personal' }, async ({ page }) => {
  test.slow();

  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin');

  const accounts = page.locator('app-personal-accounts');
  const movements = page.locator('app-personal-movements');
  const rows = movements.getByRole('list', { name: 'Movement list' }).locator('[data-movement-row]');
  const synced = () => expect(vaultSync(page)).toHaveText('Your data is synced');
  const today = localToday();
  const checking = accounts.getByRole('link', { name: /Checking/ });
  const savings = accounts.getByRole('link', { name: /Savings/ });
  const detail = accounts.locator('li[tabindex="-1"]');
  const movementDetail = movements.locator('section');
  const selectAccount = async (name: string) => {
    await personalTopic(page, 'accounts');

    await accounts.getByRole('link', { name: new RegExp(name) }).click();
  };
  const checkBalances = async (cash: string, saved: string) => {
    await personalTopic(page, 'accounts');

    await expect(checking).toContainText(cash);

    await expect(savings).toContainText(saved);
  };

  const filters = movements.getByLabel('Account', { exact: true });

  await personalTopic(page, 'movements');

  await expect(filters).toHaveCount(0);

  await beginMovement(page, 'Expense');

  await movements.getByRole('link', { name: 'Add an account' }).press('Enter');

  await expect(accounts.getByRole('heading', { name: 'Add account', exact: true, level: 1 })).toBeFocused();

  await expect(accounts.getByRole('heading', { name: 'Add account', exact: true, level: 1 })).toBeInViewport();

  await addAccount(page, 'Checking', '100');

  await synced();

  await addAccount(page, 'Savings', '0');

  await synced();

  await selectAccount('Checking');

  const backToAccounts = accounts.getByRole('link', { name: 'Back to Accounts', exact: true });

  await expect(backToAccounts).toHaveText('Accounts');

  await expect(backToAccounts).toHaveCSS('text-decoration-line', 'none');

  const accountOptions = await openMoreOptions(accounts);
  const rename = accountOptions.getByRole('button', { name: 'Rename Checking' });

  await expect(rename).toHaveCSS('padding-left', '0px');

  await rename.click();

  await expect(detail.getByLabel('Account name')).toBeFocused();

  await detail.getByLabel('Account name').fill('Checking MX');

  await detail.getByRole('button', { name: 'Save name' }).click();

  await expect(detail).toBeFocused();

  await expect(detail.getByText('$100', { exact: true })).toBeVisible();

  await synced();

  const source = movements.getByLabel('Source account', { exact: true });
  const destination = movements.getByLabel('Destination account', { exact: true });
  const movementDate = movements.getByLabel('Date', { exact: true });
  const movementAmount = movements.getByLabel('Amount', { exact: true });
  const categoryField = movements.getByRole('textbox', { name: 'Category', exact: true });
  const noteField = movements.getByLabel('Note', { exact: true });
  const add = async (kind: 'expense' | 'transfer', amount: string, note: string, category = '') => {
    await movementAmount.fill(amount);

    await categoryField.fill(category);

    await noteField.fill(note);

    await movements.getByRole('button', { name: 'Save movement', exact: true }).click();

    await synced();

    await expect(movements.getByRole('status')).toHaveText('Movement saved.');

    await expect(movementAmount).toHaveValue('');

    await expect(categoryField).toHaveValue('');

    await expect(noteField).toHaveValue('');

    await expect(movements.getByRole('heading', { name: `Add ${kind}`, level: 1 })).toBeFocused();

    await personalTopic(page, 'movements');

    await expect(rows.filter({ hasText: note })).toBeVisible();
  };

  const changeFields = movements.getByText('Change note, account or date', { exact: true });

  await beginMovement(page, 'Expense');

  await changeFields.click();

  await source.selectOption({ label: 'Checking MX (MXN)' });

  await movementDate.fill(today);

  await add('expense', '12', 'Synthetic books', 'Books');

  await personalTopic(page, 'budget');

  const budgetHeading = page.getByRole('heading', { name: 'Budget', exact: true });

  await expect(budgetHeading).toBeFocused();

  await expect(budgetHeading).toBeInViewport();

  await personalTopic(page, 'movements');

  const history = movements.getByRole('heading', { name: 'Movements' });

  await expect(history).toBeFocused();

  await expect(history).toBeInViewport();

  await movements.getByText('Filter', { exact: true }).click();

  await expect(filters).toBeVisible();

  await beginMovement(page, 'Transfer');

  await source.selectOption({ label: 'Checking MX (MXN)' });

  await destination.selectOption({ label: 'Savings (MXN)' });

  await movementDate.fill(today);

  await add('transfer', '25', 'Synthetic transfer');

  await checkBalances('$63', '$25');

  await personalTopic(page, 'movements');

  const expense = rows.filter({ hasText: 'Synthetic books' });

  await expense.getByRole('link').click();

  const editOptions = await openMoreOptions(movementDetail);

  await editOptions.getByRole('button', { name: 'Edit', exact: true }).click();

  await expect(movements.getByRole('heading', { name: 'Edit movement', level: 1 })).toBeFocused();

  await expect(movements.getByRole('heading', { name: 'Edit movement', exact: true })).toHaveCount(1);

  await movements.getByRole('textbox', { name: 'Amount', exact: true }).fill('18');

  await movements.getByRole('button', { name: 'Save changes', exact: true }).click();

  await expect(movements.getByRole('heading', { name: 'Synthetic books', level: 1 })).toBeFocused();

  await expect(movements.getByRole('heading', { name: 'Edit movement', level: 1 })).toHaveCount(0);

  await expect(page.getByRole('dialog')).toHaveCount(0);

  await synced();

  await movementDetail.getByText('Revision history').click();

  await expect(movementDetail.getByText('Now', { exact: true })).toBeVisible();

  await expect(movementDetail.getByText('Before', { exact: true })).toBeVisible();

  await expect(movementDetail.getByText('$12', { exact: true })).toBeVisible();

  await checkBalances('$57', '$25');

  await personalTopic(page, 'movements');

  const transfer = rows.filter({ hasText: 'Synthetic transfer' });

  await transfer.getByRole('link').click();

  const optionsTrigger = moreOptionsTrigger(movementDetail);
  const movementOptions = await openMoreOptions(movementDetail, 'Enter');
  const voidButton = movementOptions.getByRole('button', { name: 'Void transaction', exact: true });

  await voidButton.focus();

  await voidButton.press('Enter');

  const voidDialog = page.getByRole('dialog', { name: 'Void movement?' });

  await expect(voidDialog.getByText('Amount: MXN 25')).toBeVisible();

  const cancelVoid = voidDialog.getByRole('button', { name: 'Cancel' });
  const confirmVoid = voidDialog.getByRole('button', { name: 'Void movement', exact: true });

  await expectStackedActions([confirmVoid, cancelVoid]);

  await expect(cancelVoid).toBeFocused();

  await page.keyboard.press('Shift+Tab');

  await expect(confirmVoid).toBeFocused();

  await page.keyboard.press('Tab');

  await expect(cancelVoid).toBeFocused();

  await page.keyboard.press('Escape');

  await expect(voidDialog).toBeHidden();

  await expect(optionsTrigger).toBeFocused();

  await openMoreOptions(movementDetail);

  await voidButton.click();

  await voidDialog.getByRole('button', { name: 'Void movement', exact: true }).click();

  await expect(movementDetail.getByText('Void', { exact: true })).toBeVisible();

  await checkBalances('$82', 'No balance yet');

  await selectAccount('Savings');

  await synced();

  const archiveOptions = await openMoreOptions(accounts);

  await archiveOptions.getByRole('button', { name: 'Archive Savings' }).click();

  const archiveDialog = page.getByRole('dialog', { name: 'Archive account?' });

  await expect(archiveDialog.getByText('Savings · MXN 0')).toBeVisible();

  await archiveDialog.getByRole('button', { name: 'Archive account', exact: true }).click();

  await expect(detail).toBeFocused();

  await expect(detail.getByText('Archived', { exact: true })).toBeVisible();

  await expect(detail.getByText('No balance yet', { exact: true })).toBeVisible();

  await beginMovement(page, 'Transfer');

  await expect(source.locator('option', { hasText: 'Savings' })).toHaveCount(0);

  await expect(destination.locator('option', { hasText: 'Savings' })).toHaveCount(0);

  await synced();

  await beginMovement(page, 'Expense');

  await changeFields.click();

  await movementDate.fill('2025-06-15');

  await add('expense', '5', 'Synthetic groceries', 'Groceries');

  await checkBalances('$77', 'No balance yet');

  await personalTopic(page, 'movements');

  await movements.getByText('Filter', { exact: true }).click();

  await movements.getByLabel('Month', { exact: true }).selectOption(today.slice(0, 7));

  await movements.getByLabel('Category', { exact: true }).last().selectOption('Books');

  await expect(rows).toHaveCount(1);

  await expect(expense).toBeVisible();

  await personalTopic(page, 'accounts');

  await accounts.getByText('Balance breakdown').click();

  const breakdown = accounts.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Checking MX' }) });

  await expect(breakdown.locator('dt').nth(0)).toHaveText('Starting balance');

  await expect(breakdown.locator('dd').nth(0)).toHaveText('$95');

  await expect(breakdown.locator('dt').nth(1)).toHaveText('Net change');

  await expect(breakdown.locator('dd').nth(1)).toHaveText('-$18');

  await expect(breakdown.locator('dt').nth(2)).toHaveText('Ending balance');

  await expect(breakdown.locator('dd').nth(2)).toHaveText('$77');

  await expect(breakdown.locator('dt').nth(3)).toHaveText('From matching movements');

  await expect(breakdown.locator('dd').nth(3)).toHaveText('-$18');

  await personalTopic(page, 'movements');

  await movements.getByRole('button', { name: 'Filter', exact: true }).click();

  await movements.getByLabel('Month', { exact: true }).selectOption('2025-06');

  const movementList = movements.getByRole('list', { name: 'Movement list' });

  await expect(movementList.getByText('No movements match these filters.', { exact: true })).toBeVisible();

  await expect(rows).toHaveCount(0);

  const month = movements.getByLabel('Month', { exact: true });

  await expect(month).toHaveAccessibleDescription('This also changes the closing balances shown for your accounts.');

  await movementList.getByRole('button', { name: 'Clear filters', exact: true }).click();

  await expect(month).toHaveValue('');

  await expect(movements.getByLabel('Category', { exact: true }).last()).toHaveValue('');

  await expect(rows).toHaveCount(3);

  await month.selectOption('2025-06');

  await movements.getByLabel('Category', { exact: true }).last().selectOption('Groceries');

  await expect(rows).toHaveCount(1);

  await expect(rows.getByText('Synthetic groceries')).toBeVisible();

  await checkBalances('$95', 'No balance yet');

  await personalTopic(page, 'movements');

  const groceries = rows.filter({ hasText: 'Synthetic groceries' });

  await groceries.getByRole('link').click();

  const latestMovementOptions = await openMoreOptions(movementDetail);

  await latestMovementOptions.getByRole('button', { name: 'Edit', exact: true }).click();

  await expect(movements.getByRole('heading', { name: 'Edit movement', level: 1 })).toBeFocused();

  const amount = movements.getByRole('textbox', { name: 'Amount', exact: true });
  const save = movements.getByRole('button', { name: 'Save changes', exact: true });
  const editDialog = page.getByRole('dialog', { name: 'Confirm movement edit' });

  await amount.fill('6');

  await save.click();

  await expect(editDialog.getByText('Amount: MXN 5 → MXN 6')).toBeVisible();

  await editDialog.getByRole('button', { name: 'Cancel' }).click();

  await expect(editDialog).toBeHidden();

  await expect(amount).toHaveValue('6');

  await expect(amount).toHaveValue('6');

  await save.click();

  await editDialog.getByRole('button', { name: 'Save changes' }).click();

  await page.getByRole('link', { name: 'Back to Movements', exact: true }).click();

  await expect(groceries.getByRole('link')).toBeFocused();

  await checkBalances('$94', 'No balance yet');
});

test(
  'keeps a movement identifier out of requests and returns to the same detail',
  { tag: '@personal' },
  async ({ page }) => {
    test.slow();
    const pin = '048261';
    const note = 'Synthetic private movement';
    const email = await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await addAccount(page, 'Synthetic cash', '100');

    const editor = await beginMovement(page, 'Expense');

    await editor.getByLabel('Amount', { exact: true }).fill('10');

    await editor.getByText('Change note, account or date', { exact: true }).click();

    await editor.getByLabel('Note', { exact: true }).fill(note);

    await editor.getByRole('button', { name: 'Save movement', exact: true }).click();

    await expect(page.locator('app-personal-movements').getByRole('status')).toHaveText('Movement saved.');

    await personalTopic(page, 'movements');

    const row = page.getByRole('list', { name: 'Movement list' }).getByRole('link', { name: new RegExp(note) });
    const href = await row.getAttribute('href');
    const detail = new URL(href!, page.url());
    const id = decodeURIComponent(detail.hash.slice(1));
    const requests = new Set<string>();

    expect(id).toMatch(/^[a-f0-9-]{36}$/i);
    expect(detail.pathname).toBe('/app/en/personal/movements/detail');

    page.context().on('request', (request) => {
      const { pathname, search } = new URL(request.url());

      requests.add(pathname + search);
    });

    await row.click();

    await expect(page.getByRole('heading', { name: note, exact: true })).toBeVisible();

    await expect(
      page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Personal' }),
    ).toHaveAttribute('aria-current', 'page');

    const editOptions = await openMoreOptions(page);

    await editOptions.getByRole('button', { name: 'Edit', exact: true }).click();

    const edit = new URL(page.url());

    expect(edit.pathname).toBe('/app/en/personal/movements/edit');
    expect(edit.hash).toBe(detail.hash);

    await page.reload();

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(page.getByRole('heading', { name: 'Edit movement', level: 1 })).toBeVisible();

    await page.goBack();

    await expect(page).toHaveURL(detail.href);

    await page.goForward();

    await expect(page).toHaveURL(edit.href);

    await lockPersonalVault(page);

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(page.getByRole('heading', { name: 'Edit movement', level: 1 })).toBeVisible();

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    await expireSession(email);

    const signInDetail = new URL(detail);

    signInDetail.search = '?schedule=monthly&day=2026-12-24';

    await page.goto(signInDetail.href);

    await openPasswordSignIn(page);

    await page.getByLabel('Email address', { exact: true }).fill(email);

    await page.getByLabel('Password', { exact: true }).fill(password);

    await completeAuthRequest(page, 'password/sign-in', () =>
      page.getByRole('button', { name: 'Sign in', exact: true }).click(),
    );

    await expect(page.getByRole('heading', { name: 'Confirm your sign-in', exact: true })).toBeVisible();

    const emailCode = await readMailCode(email);

    await page.getByLabel('Verification code', { exact: true }).fill(emailCode);

    await expect(page).toHaveURL(signInDetail.href);

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(page.getByRole('heading', { name: note, exact: true })).toBeVisible();

    expect([...requests].some((url) => url.startsWith('/app/en/personal/movements/edit'))).toBe(true);
    expect([...requests].some((url) => url.includes(id))).toBe(false);
  },
);
