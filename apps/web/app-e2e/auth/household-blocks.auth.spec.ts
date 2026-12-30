import { authClientHeaders, expect, signup, test } from './support/fixtures';
import { addExpense, createHousehold, householdHome, householdSync, joinHousehold } from './support/household';
import { setupPersonalVault, vaultSync } from './support/ledger';

test(
  'publishes a Household block move for the second member',
  { tag: ['@household', '@sync'] },
  async ({ page: owner, browser, baseURL }) => {
    // The default fixture keeps the API switch off.
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(process.env['E2E_HOUSEHOLD_BLOCKS'] !== 'on', 'Requires the Household block writer test server');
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

      await owner.getByRole('link', { name: 'Edit', exact: true }).click();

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
