import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { localCalendarDate } from '@nive/finance';
import { householdBlockEntryLimit } from '@nive/household';
import { z } from 'zod';

import { authClientHeaders, expect, signup, test, waitForRequestWindow } from './support/fixtures';
import {
  addExpense,
  createHousehold,
  householdHome,
  householdPin,
  householdSync,
  joinHousehold,
  localPin,
  openHousehold,
} from './support/household';
import { setupPersonalVault, vaultSync } from './support/ledger';
import { approveRuntimeAccount } from './support/runtime';

const participantTotals = z.object({
  data: z.object({
    totals: z.object({
      spentMinor: z.string(),
      contributedMinor: z.string(),
      members: z.array(z.object({ id: z.uuid() })),
    }),
  }),
});

const count = process.env['MEASURE_HOUSEHOLD_IMPORT'] === '1' ? householdBlockEntryLimit - 1 : 6_000;

test(
  'imports a large Household and reconciles both members on a throttled phone',
  { tag: ['@household', '@sync'] },
  async ({ page: owner, browser, browserName, baseURL, runtime }, info) => {
    test.setTimeout(240_000);
    // eslint-disable-next-line playwright/no-skipped-test -- CPU throttling uses the Chromium DevTools protocol.
    test.skip(browserName !== 'chromium', 'CPU throttling requires Chromium.');

    const memberContext = await browser.newContext({
      baseURL,
      extraHTTPHeaders: authClientHeaders(),
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });

    try {
      const member = await memberContext.newPage();
      const email = await signup(owner);
      const memberEmail = await signup(member);

      await owner.goto('/app/en/personal');

      await setupPersonalVault(owner, 'pin');

      await householdHome(owner);

      await createHousehold(owner);

      await joinHousehold(owner, member, memberEmail, 'Synthetic second member');

      const memberHome = member.url();

      await member.goto('about:blank');

      const local = await runtime(new URL(owner.url()).origin);

      await approveRuntimeAccount(owner, local, email);

      const link = local.command(['household', 'link']);

      await link.respond('New household vault PIN: ', '208146');

      await link.respond('Confirm new household vault PIN: ', '208146');

      const approvalUrl = await link.approvalUrl();
      const approval = new URL(approvalUrl);
      const scopeId = z.uuid().parse(approval.searchParams.get('scopeId'));
      const code = /^Vault pairing code: (\d{8})$/m.exec(link.output())![1];

      await waitForRequestWindow();

      await owner.goto(approval.href);

      await owner.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

      await openHousehold(owner, householdPin);

      await owner.getByRole('link', { name: 'Review request', exact: true }).click();

      await owner.getByLabel('Pairing code', { exact: true }).fill(code);

      await owner.getByLabel('Your PIN', { exact: true }).fill(householdPin);

      await owner.getByRole('button', { name: 'Approve this device', exact: true }).click();

      await link.success();

      const mcp = await local.connectMcp();

      try {
        const month = localCalendarDate().slice(0, 7);
        const before = await mcp.call('nive_household_month', { scopeId, month });
        const [{ id: ownerId }] = participantTotals.parse(before.structuredContent).data.totals.members;
        const [year, monthNumber] = month.split('-').map(Number);
        let spent = 0;
        let contributed = 0;
        const rows = Array.from({ length: count }, (_, index) => {
          const offset = index % 24;
          const date = new Date(Date.UTC(year, monthNumber - 1 - offset, 1)).toISOString().slice(0, 10);
          const id = crypto.randomUUID();

          if (Math.floor(index / 24) % 5 === 0) {
            contributed += offset === 0 ? 200 : 0;

            return {
              currency: 'MXN',
              kind: 'add-contribution',
              value: { id, date, amountMinor: '200', memberId: ownerId, note: 'Synthetic contribution' },
            };
          }

          spent += offset === 0 ? 100 : 0;

          return {
            currency: 'MXN',
            kind: 'add-expense',
            value: { id, date, amountMinor: '100', payerId: ownerId, description: 'Synthetic imported expense' },
          };
        });
        const path = join(local.directory, 'synthetic-household.json');

        await writeFile(path, JSON.stringify({ scopeId, rows }));

        const importStart = performance.now();
        const load = local.command(['household', 'import', '--file', path]);

        await load.respond(`See all ${count} rows? [y/N] `, 'n');

        expect(load.output()).toMatch(/SHA-256 [a-f0-9]{64}/);

        await load.respond('Apply this plan? [y/N] ', 'y');

        const [exitCode] = await load.finished;

        expect(exitCode, 'Expected the terminal import to finish successfully').toBe(0);

        const importMs = performance.now() - importStart;
        const after = await mcp.call('nive_household_month', { scopeId, month });

        expect(participantTotals.parse(after.structuredContent).data.totals).toMatchObject({
          spentMinor: String(spent),
          contributedMinor: String(contributed),
        });

        const cdp = await memberContext.newCDPSession(member);

        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

        const openStart = performance.now();

        await member.goto(memberHome);

        await openHousehold(member, localPin);

        const amount = (minor: number) =>
          new Intl.NumberFormat('en-US', {
            style: 'currency',
            currency: 'MXN',
            currencyDisplay: 'narrowSymbol',
            ...(minor % 100 === 0 && { minimumFractionDigits: 0, maximumFractionDigits: 0 }),
          }).format(minor / 100);
        const spentTotal = member.locator('[data-household-spent]');

        await expect(spentTotal).toHaveText(amount(spent), householdSync);

        await expect(member.locator('[data-household-contributed]')).toContainText(amount(contributed), householdSync);

        const openMs = performance.now() - openStart;

        await member.getByRole('link', { name: 'View all', exact: true }).click();

        await expect(member.locator('a[href*="/expenses/detail"][href*="#"]')).toHaveCount(25);

        const monthStart = performance.now();

        await member.getByRole('button', { name: 'Previous month', exact: true }).click();

        const previous = new Date(Date.UTC(year, monthNumber - 2, 1)).toISOString().slice(0, 10);

        const firstDay = member.locator('[aria-labelledby^="household-day-"]').first();

        await expect(firstDay.getByRole('heading').locator('time')).toHaveAttribute('datetime', previous);

        await expect(firstDay.locator('a[href*="/expenses/detail"][href*="#"]').first()).toBeVisible();

        const monthMs = performance.now() - monthStart;

        await member.getByRole('button', { name: 'Next month', exact: true }).click();

        await householdHome(member);

        const addStart = performance.now();

        await addExpense(member, 'Synthetic phone expense');

        await expect(vaultSync(member)).toHaveText('Your data is synced', householdSync);

        await expect(spentTotal).toContainText(amount(spent + 850), householdSync);

        const addAndSyncMs = performance.now() - addStart;
        const ownerTotal = await mcp.call('nive_household_month', { scopeId, month });

        expect(participantTotals.parse(ownerTotal.structuredContent).data.totals.spentMinor).toBe(String(spent + 850));

        const timings = Object.fromEntries(
          Object.entries({ count, cpuThrottle: 4, importMs, openMs, monthMs, addAndSyncMs }).map(([name, time]) => [
            name,
            Math.round(time),
          ]),
        );

        await info.attach('synthetic Household timings', {
          body: JSON.stringify(timings),
          contentType: 'application/json',
        });

        process.stdout.write(`Synthetic Household timings ${JSON.stringify(timings)}\n`);
      } finally {
        await mcp.close();
      }
    } finally {
      await memberContext.close();
    }
  },
);
