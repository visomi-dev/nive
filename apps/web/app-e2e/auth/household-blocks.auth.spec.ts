import { householdLedgerObjectId } from '@nive/household/access';
import type { Page, Route } from '@playwright/test';
import { rosterSchema, syncPushRequestSchema } from '@visomi-stack/shared-db';

import { authClientHeaders, expect, signup, test, waitForRequestWindow } from './support/fixtures';
import {
  addExpense,
  createHousehold,
  householdHome,
  householdPin,
  householdSync,
  joinHousehold,
  openHousehold,
} from './support/household';
import { captureKeptChange, discardKeptChange, keptChangeDialog, keptChangeNotice } from './support/kept-change';
import { setupPersonalVault, vaultSync } from './support/ledger';
import { openMoreOptions } from './support/more-options';
import { encryptedLedger } from './support/sync-retry';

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

      await member.getByRole('link', { name: 'View all', exact: true }).click();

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

test(
  'reviews a Household change after another member saves first',
  { tag: ['@household', '@sync'] },
  async ({ page: owner, browser, baseURL }) => {
    test.setTimeout(240_000);

    const peer = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });
    const description = 'Demo Pharmacy';
    const differentExpense = 'Demo Groceries';

    try {
      const member = await peer.newPage();

      await signup(owner);

      const email = await signup(member);

      await owner.goto('/app/en/personal');

      await setupPersonalVault(owner, 'pin');

      await householdHome(owner);

      await createHousehold(owner);

      await joinHousehold(owner, member, email, 'Demo member');

      await queueHouseholdEdit(
        owner,
        async () => {
          await owner.getByRole('link', { name: 'Add expense', exact: true }).click();

          await owner.getByLabel('Amount', { exact: true }).fill('250');

          await owner.getByLabel('Description', { exact: true }).fill(description);
        },
        () => addExpense(member, differentExpense),
      );

      const notice = keptChangeNotice(owner);
      const dialog = keptChangeDialog(owner);
      const review = notice.getByRole('button', { name: 'Review change' });

      await expect(notice).toContainText(description);

      await expect(notice).toContainText('Another change was saved first.');

      await expect(review).toBeVisible();

      const kept = await encryptedLedger(owner);

      expect(JSON.stringify(kept).includes(description)).toBe(false);

      await captureKeptChange(owner, 'household-message-en');

      await waitForRequestWindow(28);

      await review.click();

      await expect(dialog).toContainText(description);

      await captureKeptChange(owner, 'household-review-en');

      await owner.keyboard.press('Escape');

      await expect(review).toBeFocused();

      await expect(notice).toContainText(description);

      await review.click();

      await dialog.getByRole('button', { name: 'Save change', exact: true }).click();

      await expect(notice).toHaveCount(0, householdSync);

      await expect(vaultSync(owner)).toHaveText('Your data is synced', householdSync);

      const synced = await encryptedLedger(owner);

      expect(synced.every(({ store, values }) => store !== 'outbox' || !values.length)).toBe(true);

      await householdHome(owner);

      await expect(owner.getByRole('link', { name: new RegExp(description) })).toHaveCount(1);

      await expect(owner.getByRole('link', { name: new RegExp(differentExpense) })).toBeVisible();

      await expect(member.getByRole('link', { name: new RegExp(description) })).toBeVisible(householdSync);

      await waitForRequestWindow(30);

      await queueHouseholdEdit(
        owner,
        () => editHouseholdAmount(owner, description, '260'),
        async () => {
          await editHouseholdAmount(member, description, '280');

          await member.getByRole('button', { name: 'Save transaction' }).click();

          await expect(vaultSync(member)).toHaveText('Your data is synced', householdSync);
        },
      );

      await expect(owner.getByLabel('Amount', { exact: true })).toHaveValue(/^260(?:\.00)?$/);

      await expect(owner.getByRole('button', { name: 'Save transaction' })).toBeDisabled();

      await review.click();

      await expect(dialog.getByText('Changed since you edited it')).toBeVisible();

      await expect(dialog).toContainText('280');

      await expect(dialog).toContainText('260');

      await expect(dialog.getByRole('button', { name: 'Save change', exact: true })).toHaveCount(0);

      await captureKeptChange(owner, 'household-changed-en');

      await dialog.getByRole('button', { name: 'Close review' }).click();

      await expect(owner.getByLabel('Amount', { exact: true })).toHaveValue(/^260(?:\.00)?$/);

      await discardHouseholdConflict(owner);

      await expect(notice).toHaveCount(0);
    } finally {
      await peer.close();
    }
  },
);

async function queueHouseholdEdit(owner: Page, fill: () => Promise<void>, otherSave: () => Promise<void>) {
  const push = '**/api/vault/**/sync/push';

  await owner.route(push, (route) => route.abort('failed'));

  try {
    await fill();

    await owner.getByRole('button', { name: 'Save transaction' }).click();

    await expect(owner.getByText('A Household upload is waiting to sync.', { exact: true })).toBeVisible(householdSync);

    await otherSave();
  } finally {
    await owner.unroute(push);
  }

  const retry = owner.getByRole('button', { name: 'Sync data again', exact: true });
  const notice = keptChangeNotice(owner);

  await expect(retry.or(notice).first()).toBeVisible(householdSync);

  const retryVisible = await retry.isVisible();

  if (retryVisible) {
    await retry.click();
  }

  await expect(notice).toBeVisible(householdSync);
}

async function editHouseholdAmount(page: Page, description: string, amount: string) {
  await page.getByRole('link', { name: new RegExp(description) }).click();

  const menu = await openMoreOptions(page);

  await menu.getByRole('link', { name: 'Edit', exact: true }).click();

  await page.getByLabel('Amount', { exact: true }).fill(amount);
}

async function discardHouseholdConflict(page: Page) {
  if (!process.env['VIS745_SCREENSHOTS_DIR']) {
    await discardKeptChange(page);

    return;
  }

  await page.goto(page.url().replace('/app/en/', '/app/es/'));

  const review = keptChangeNotice(page).getByRole('button', { name: 'Revisar cambio' });
  const pin = page.getByLabel('Tu PIN', { exact: true }).and(page.locator('input:enabled'));

  await expect(pin.or(review).filter({ visible: true }).first()).toBeVisible(householdSync);

  const needsPin = await pin.isVisible();

  if (needsPin) {
    await pin.fill(householdPin);
  }

  await expect(review).toBeVisible(householdSync);

  await captureKeptChange(page, 'household-message-es');

  await review.click();

  const dialog = keptChangeDialog(page);

  await expect(dialog.getByText('Cambió desde que lo editaste')).toBeVisible();

  await captureKeptChange(page, 'household-changed-es');

  await dialog.getByRole('button', { name: 'Cerrar revisión' }).click();

  await keptChangeNotice(page).getByRole('button', { name: 'Descartar', exact: true }).click();

  await dialog.getByRole('button', { name: 'Descartar', exact: true }).click();
}
