import { householdLedgerObjectId } from '@nive/household/access';
import type { Route } from '@playwright/test';
import { rosterSchema, syncPushRequestSchema } from '@visomi-stack/shared-db';

import { authClientHeaders, expect, signup, test } from './support/fixtures';
import {
  addExpense,
  createHousehold,
  householdHome,
  householdPin,
  householdSync,
  joinHousehold,
  openHousehold,
} from './support/household';
import { setupPersonalVault, vaultSync } from './support/ledger';
import { openMoreOptions } from './support/more-options';

test(
  'publishes a Household block move for the second member',
  { tag: ['@household', '@sync'] },
  async ({ page: owner, browser, baseURL }) => {
    test.setTimeout(150_000);
    const description = 'Synthetic monthly Household expense';
    const memberContext = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      const member = await memberContext.newPage();

      await signup(owner);

      const email = await signup(member);

      await owner.goto('/app/en/personal');

      await setupPersonalVault(owner, 'pin');

      await householdHome(owner);

      await createHousehold(owner);

      await addExpense(owner, description);

      await joinHousehold(owner, member, email, 'Synthetic second member');

      await owner.getByRole('link', { name: new RegExp(description) }).click();

      const date = await owner.locator('time[datetime]').getAttribute('datetime');
      const previous = new Date(`${date!.slice(0, 7)}-01T12:00:00Z`);

      previous.setUTCMonth(previous.getUTCMonth() - 1);
      const moved = previous.toISOString().slice(0, 10);

      const expenseOptions = await openMoreOptions(owner);

      await expenseOptions.getByRole('link', { name: 'Edit', exact: true }).click();

      await owner.getByLabel('Date', { exact: true }).fill(moved);

      const pushed = owner.waitForRequest(
        (request) => request.url().endsWith('/sync/push') && request.postDataJSON()?.householdBlocks === true,
      );

      await owner.getByRole('button', { name: 'Save transaction' }).click();

      await pushed;

      await expect(vaultSync(owner)).toHaveText('Your data is synced', householdSync);

      await member.getByRole('link', { name: /^(View all|Expenses and contributions)$/ }).click();

      await member.getByRole('button', { name: 'Previous month', exact: true }).click();

      await expect(member.getByText(description, { exact: true })).toBeVisible(householdSync);
    } finally {
      await memberContext.close();
    }
  },
);

async function legacyRoster(route: Route): Promise<void> {
  const response = await route.fetch();

  // The scope has no roster until its first device enrolls.
  if (!response.ok()) {
    await route.fulfill({ response });

    return;
  }

  const body: unknown = await response.json();
  const roster = rosterSchema.parse(body);

  expect(roster.householdBlocks).toBe(true);
  delete roster.householdBlocks;

  await route.fulfill({ response, json: roster });
}

test('reopens and updates a legacy Household with blocks enabled', { tag: '@household' }, async ({ page }) => {
  test.setTimeout(120_000);
  const rosterPath = '**/api/vault/tenants/*/scopes/*/domains/private-resources/devices';
  const pushPath = '**/api/vault/**/sync/push';
  const description = 'Synthetic legacy Household expense';

  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin');

  await householdHome(page);

  // Present the old writer capability while creating the fixture through the real browser and API.
  await page.route(rosterPath, legacyRoster);

  await createHousehold(page);

  const created = page.waitForRequest(pushPath);

  await addExpense(page, description);

  const createdRequest = await created;
  const legacy = syncPushRequestSchema.parse(createdRequest.postDataJSON());

  expect(legacy.householdBlocks).toBeUndefined();
  expect(legacy.writes.map(({ envelope }) => envelope.context.objectId)).toEqual([householdLedgerObjectId]);

  await page.unroute(rosterPath);

  const registered = page.waitForResponse(rosterPath, householdSync);

  await page.reload();

  await openHousehold(page, householdPin);

  const rosterResponse = await registered;
  const rosterBody: unknown = await rosterResponse.json();

  expect(rosterSchema.parse(rosterBody).householdBlocks).toBe(true);

  await page.getByRole('link', { name: new RegExp(description) }).click();

  const expenseOptions = await openMoreOptions(page);

  await expenseOptions.getByRole('link', { name: 'Edit', exact: true }).click();

  await page.getByLabel('Amount', { exact: true }).fill('9.50');

  const updated = page.waitForRequest(pushPath);

  await page.getByRole('button', { name: 'Save transaction', exact: true }).click();

  const updatedRequest = await updated;
  const saved = syncPushRequestSchema.parse(updatedRequest.postDataJSON());

  expect(saved.householdBlocks).toBeUndefined();
  expect(saved.writes.map(({ envelope }) => envelope.context.objectId)).toEqual([householdLedgerObjectId]);

  await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

  await expect(page.getByRole('link', { name: new RegExp(description) })).toContainText('9.50');
});
