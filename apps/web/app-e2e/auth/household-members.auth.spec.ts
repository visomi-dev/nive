import { exampleVaultWorkspacePageSchema } from '@visomi-stack/shared-db';

import { authClientHeaders, expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { createLedgerAccount, setupPersonalVault, vaultSync } from './support/ledger';
import {
  addExpense,
  createHousehold,
  householdSync,
  joinHousehold,
  localPin,
  openHousehold,
  removeHouseholdMember,
} from './support/household';

const ownerPersonal = 'Synthetic owner’s personal cash';
const memberPersonal = 'Synthetic member’s personal cash';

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

      await expect(vaultSync(owner)).toHaveText('Your data is synced');

      const ownerWorkspaces = await owner.request.get('/api/vault/workspaces');
      const ownerWorkspacePage: unknown = await ownerWorkspaces.json();
      const originalDirectory = exampleVaultWorkspacePageSchema.parse(ownerWorkspacePage);
      const personal = originalDirectory.items.find(({ kind }) => kind === 'personal')!;

      await owner
        .getByRole('navigation', { name: 'Primary navigation' })
        .getByRole('link', { name: 'Household' })
        .click();

      await createHousehold(owner);

      await addExpense(owner, 'Synthetic expense before invitation');

      await joinHousehold(owner, member, memberEmail, 'Synthetic invited member');

      await waitForRequestWindow();

      await owner.context().setExtraHTTPHeaders(authClientHeaders());

      await joinHousehold(owner, survivor, survivorEmail, 'Synthetic survivor');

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

      await removeHouseholdMember(owner, 'Synthetic invited member');

      await expect(member.getByText('This account doesn’t have access to the backup workspace.')).toBeVisible(
        householdSync,
      );

      await expect(survivor.getByText('Synthetic shared expense')).toBeVisible(householdSync);

      await expect(vaultSync(survivor)).toHaveText('Your data is synced', householdSync);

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
