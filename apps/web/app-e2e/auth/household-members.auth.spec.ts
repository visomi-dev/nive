import type { Page } from '@playwright/test';
import { exampleVaultWorkspacePageSchema } from '@visomi-stack/shared-db';

import { authClientHeaders, expect, saveRecoveryKey, signup, test, waitForRequestWindow } from './support/fixtures';
import { createLedgerAccount, setupPersonalVault, vaultSync } from './support/ledger';

const householdPin = '048261';
const localPin = '063894';
const ownerPersonal = 'Synthetic owner’s personal cash';
const memberPersonal = 'Synthetic member’s personal cash';
// A connected vault checks every 30 seconds if it misses a realtime hint. Allow time for the pull to finish.
const householdSync = { timeout: 45_000 };

async function openHousehold(page: Page, pin: string) {
  const unlock = page.getByLabel('Local unlock PIN', { exact: true });

  await Promise.race([
    unlock.waitFor({ state: 'visible' }),
    page.getByRole('heading', { name: 'Monthly totals' }).waitFor({ state: 'visible' }),
  ]);

  const locked = await unlock.isVisible();

  if (locked) {
    await unlock.fill(pin);
  }

  await expect(page.getByRole('heading', { name: 'Monthly totals' })).toBeVisible(householdSync);

  await expect(vaultSync(page)).toHaveText('Vault synced', householdSync);
}

async function addExpense(page: Page, description: string, participant?: string) {
  await page.getByRole('button', { name: 'Add expense' }).click();

  if (participant) {
    await page.getByLabel('Paid by').selectOption({ label: participant });
  }

  await page.getByLabel('Amount', { exact: true }).fill('8.50');

  await page.getByLabel('Description', { exact: true }).fill(description);

  const save = page.getByRole('button', { name: 'Save entry' });

  await save.click();

  // The expense can render from the local outbox before this save finishes.
  await expect(save).toBeHidden(householdSync);

  await expect(vaultSync(page)).toHaveText('Vault synced', householdSync);

  await expect(page.getByText(description)).toBeVisible();
}

async function join(owner: Page, recipient: Page, email: string, name: string) {
  await owner.getByLabel('Invitee email address').fill(email);

  await owner.getByLabel('Invitee display name').fill(name);

  await owner.getByRole('button', { name: 'Create invitation' }).click();

  const url = await owner.getByLabel('Invitation link').inputValue();

  await owner.getByRole('button', { name: 'Close invitation link' }).click();

  await recipient.goto(url);

  await expect(recipient.getByText(/see all household history/)).toBeVisible();

  await expect(recipient.getByRole('heading', { name: 'Monthly totals' })).toHaveCount(0);

  await recipient.getByRole('button', { name: 'Accept invitation' }).click();

  await recipient.getByRole('button', { name: 'Use a local PIN' }).click();

  await recipient.getByLabel('Local PIN', { exact: true }).fill(localPin);

  await recipient.getByLabel('Confirm local PIN', { exact: true }).fill(localPin);

  await recipient.getByRole('button', { name: 'Set PIN and request approval' }).click();

  const code = recipient.getByTestId('household-pairing-code');

  await expect(code).toHaveText(/^\d{4} \d{4}$/);

  await owner.getByRole('button', { name: 'Refresh members and invitations' }).click();

  await owner
    .getByRole('listitem')
    .filter({ hasText: name })
    .getByRole('button', { name: 'Review enrollment' })
    .click();

  const expectedCode = await code.innerText();

  await expect(owner.getByLabel('Pairing code')).toBeVisible();

  await owner.getByLabel('Pairing code').fill(expectedCode);

  await owner
    .getByRole('region', { name: `Approve ${name}’s device` })
    .getByLabel('Confirm local PIN')
    .fill(householdPin);

  await owner.getByRole('button', { name: 'Approve device' }).click();

  await expect(owner.getByText('Membership approved.', { exact: false })).toBeVisible({ timeout: 35_000 });

  await recipient.getByRole('button', { name: 'Finish joining' }).click();

  await openHousehold(recipient, localPin);
}

test(
  'shares Household with two accounts and rotates away a removed member',
  { tag: ['@household', '@personal', '@sync'] },
  async ({ page: owner, browser, baseURL }) => {
    test.setTimeout(220_000);
    const memberContext = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });
    const survivorContext = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      const member = await memberContext.newPage();
      const survivor = await survivorContext.newPage();

      await signup(owner);

      const memberEmail = await signup(member);
      const survivorEmail = await signup(survivor);

      await owner
        .getByRole('navigation', { name: 'Primary navigation' })
        .getByRole('link', { name: 'Personal finances' })
        .click();

      await setupPersonalVault(owner, 'pin', '072461');

      await createLedgerAccount(owner, ownerPersonal);

      await expect(vaultSync(owner)).toHaveText('Vault synced');

      const ownerWorkspaces = await owner.request.get('/api/vault/workspaces');
      const ownerWorkspacePage: unknown = await ownerWorkspaces.json();
      const originalDirectory = exampleVaultWorkspacePageSchema.parse(ownerWorkspacePage);
      const personal = originalDirectory.items.find(({ kind }) => kind === 'personal')!;

      await owner
        .getByRole('navigation', { name: 'Primary navigation' })
        .getByRole('link', { name: 'Household' })
        .click();

      await owner.getByRole('button', { name: 'Create household vault' }).click();

      await owner.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

      await owner.getByLabel('Local unlock PIN', { exact: true }).fill(householdPin);

      await owner.getByLabel('Confirm your new PIN', { exact: true }).fill(householdPin);

      await owner.getByRole('button', { name: 'Set up with PIN' }).click();

      await saveRecoveryKey(owner);

      await owner.getByLabel('Your display name').fill('Synthetic owner');

      await owner.getByLabel('Household currency').selectOption('MXN');

      await owner.getByRole('button', { name: 'Start household ledger' }).click();

      await expect(owner.getByRole('heading', { name: 'Monthly totals' })).toBeVisible();

      await expect(vaultSync(owner)).toHaveText('Vault synced');

      await addExpense(owner, 'Synthetic expense before invitation');

      await join(owner, member, memberEmail, 'Synthetic invited member');

      await waitForRequestWindow();

      await join(owner, survivor, survivorEmail, 'Synthetic survivor');

      await expect(member.getByText('Synthetic expense before invitation')).toBeVisible(householdSync);

      await expect(survivor.getByText('Synthetic expense before invitation')).toBeVisible(householdSync);

      await addExpense(member, 'Synthetic shared expense', 'Synthetic invited member');

      await Promise.all([
        expect(owner.getByText('Synthetic shared expense')).toBeVisible(householdSync),
        expect(survivor.getByText('Synthetic shared expense')).toBeVisible(householdSync),
      ]);

      const memberHousehold = member.url();

      await member
        .getByRole('navigation', { name: 'Primary navigation' })
        .getByRole('link', { name: 'Personal finances' })
        .click();

      await expect(member.getByText(ownerPersonal, { exact: true })).toHaveCount(0);

      await setupPersonalVault(member, 'pin', '071245');

      await createLedgerAccount(member, memberPersonal);

      await expect(member.getByText(memberPersonal, { exact: false }).first()).toBeVisible();

      await expect(member.getByText(ownerPersonal, { exact: true })).toHaveCount(0);

      const memberWorkspaces = await member.request.get('/api/vault/workspaces');
      const memberWorkspacePage: unknown = await memberWorkspaces.json();
      const directory = exampleVaultWorkspacePageSchema.parse(memberWorkspacePage);

      expect(directory.items.filter(({ kind }) => kind === 'personal')).toHaveLength(1);
      expect(directory.items.every(({ scopeId }) => scopeId !== personal.scopeId)).toBe(true);

      await member.goto(memberHousehold);

      await openHousehold(member, localPin);

      const row = owner.getByRole('listitem').filter({ hasText: 'Synthetic invited member · Member' });

      await row.getByRole('button', { name: 'Remove member' }).click();

      await expect(owner.getByText(/still have copies of data or keys/)).toBeVisible();

      await owner.getByRole('button', { name: 'Remove member and rotate key' }).click();

      await expect(owner.getByRole('heading', { name: 'Save your household recovery file' })).toBeVisible();

      await expect(member.getByText('This account doesn’t have access to the backup workspace.')).toBeVisible(
        householdSync,
      );

      await expect(survivor.getByText('Synthetic shared expense')).toBeVisible(householdSync);

      await expect(vaultSync(survivor)).toHaveText('Vault synced', householdSync);

      await addExpense(survivor, 'Synthetic expense after removal', 'Synthetic survivor');

      await expect(owner.getByText('Synthetic expense after removal')).toBeVisible(householdSync);

      const family = directory.items.find(({ kind }) => kind === 'family')!;
      const path = `/api/vault/tenants/${family.tenantId}/scopes/${family.scopeId}/domains/private-resources/devices`;

      const response = await member.request.get(path);

      expect(response.status()).toBe(403);

      await member.goto(memberHousehold);

      await expect(member.getByText('This account doesn’t have access to the backup workspace.')).toBeVisible();

      await expect(member.getByText('Synthetic expense after removal')).toHaveCount(0);
    } finally {
      await memberContext.close();

      await survivorContext.close();
    }
  },
);
