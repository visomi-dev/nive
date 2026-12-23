import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { budgetPeriodContaining, localCalendarDate, nextBudgetPeriod, previousBudgetPeriod } from '@nive/finance';
import { z } from 'zod';

import { expect, signup, test } from './support/fixtures';
import { completeVaultPull, publishLedgerAccount, setLedgerDay, setupPersonalVault, vaultSync } from './support/ledger';
import {
  approveRuntimeAccount,
  connectRuntimeMcp,
  joinRuntimeVault,
  reviewRuntimeTransactionPlan,
  runtime,
  runtimeProcess,
} from './support/runtime';

const browserPin = '048261';
const checking = 'Synthetic checking';
const savings = 'Synthetic savings';
const goal = 'Synthetic bicycle';

test.use({ actionTimeout: 15_000, timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone });

test(
  'approves a goal contribution in the terminal and tracks a browser deposit in the budget',
  { tag: ['@runtime', '@personal'] },
  async ({ page, baseURL }) => {
    test.slow();

    const local = await runtime(baseURL!);
    const today = localCalendarDate();
    const current = budgetPeriodContaining('monthly', today);
    const previous = previousBudgetPeriod(current);
    const next = nextBudgetPeriod(current);
    const startMonth = next.start.slice(0, 7);

    try {
      await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      const email = await signup(page);

      await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

      await setupPersonalVault(page, 'pin', browserPin);

      await publishLedgerAccount(page, checking);

      const personalUrl = page.url();
      const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });

      await accounts.getByLabel('Account name', { exact: true }).fill(savings);

      await accounts.getByLabel('Currency', { exact: true }).selectOption('MXN');

      await accounts.getByLabel('Account type', { exact: true }).selectOption('savings');

      await accounts.getByRole('button', { name: 'Add account', exact: true }).click();

      await page
        .getByRole('dialog', { name: 'Add this account?' })
        .getByRole('button', { name: 'Add account' })
        .click();

      await expect(accounts.getByText(savings, { exact: true })).toBeVisible();

      await accounts.getByText('Add goal', { exact: true }).click();

      await accounts.getByLabel('Goal name', { exact: true }).fill(goal);

      await accounts.getByLabel('Goal amount', { exact: true }).fill('1000.00');

      await accounts.getByLabel('Start date', { exact: true }).fill(today);

      await accounts.getByLabel('Goal date', { exact: true }).fill(next.end);

      await accounts.getByRole('button', { name: 'Review goal', exact: true }).click();

      await page
        .getByRole('dialog', { name: 'Create this goal?' })
        .getByRole('button', { name: 'Create goal' })
        .click();

      await expect(accounts.getByText('Goal created.', { exact: true })).toBeVisible();

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      const approval = await page.context().newPage();

      try {
        await approveRuntimeAccount(approval, local.env, email);
      } finally {
        await approval.close();
      }

      await joinRuntimeVault(page, local, '759206', browserPin);

      const mcp = await connectRuntimeMcp(local.env);

      try {
        const response = await mcp.call('nive_list_accounts');
        const { data, untrusted } = z
          .object({
            data: z.object({ accounts: z.array(z.object({ id: z.uuid(), name: z.string() })) }),
            untrusted: z.object({ provenance: z.literal('possibly-imported-file'), paths: z.array(z.string()) }),
          })
          .parse(response.structuredContent);
        const sourceIndex = data.accounts.findIndex(({ name }) => name === checking);

        expect(sourceIndex).toBeGreaterThanOrEqual(0);
        expect(untrusted.paths).toContain(`/data/accounts/${sourceIndex}/name`);
        const exports = [];

        for (const [kind, amountMinor] of [
          ['income', '100000'],
          ['expense', '20000'],
        ]) {
          const pending = await mcp.call('nive_add_transaction', {
            requestId: crypto.randomUUID(),
            movement: {
              kind,
              accountId: data.accounts[sourceIndex].id,
              date: previous.end,
              amountMinor,
              note: 'Synthetic cash flow',
            },
          });
          const { path } = z
            .object({ status: z.literal('exported'), path: z.string() })
            .parse(pending.structuredContent);

          exports.push(path);
        }

        await expect(mcp.call('nive_list_transactions')).resolves.toMatchObject({
          structuredContent: { status: 'ok', data: { transactions: [] } },
        });

        for (const path of exports) {
          await expect(reviewRuntimeTransactionPlan(local, path, 'y')).resolves.toEqual({
            status: 'applied',
            data: { results: [{ movementId: expect.any(String) }] },
          });

          await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
        }

        await expect(mcp.call('nive_list_goals', { currency: 'MXN' })).resolves.toMatchObject({
          structuredContent: {
            status: 'ok',
            data: { goals: [{ name: goal, progressMinor: '0' }] },
            untrusted: { provenance: 'possibly-imported-file', paths: ['/data/goals/0/name'] },
          },
        });

        await expect(
          mcp.call('nive_propose_goal_contributions', { currency: 'MXN', startMonth }),
        ).resolves.toMatchObject({
          structuredContent: {
            status: 'ok',
            data: { estimate: { recommendedFloorMinor: '80000', allocations: [{ goalName: goal }] } },
            untrusted: { paths: expect.arrayContaining(['/data/estimate/allocations/0/goalName']) },
          },
        });
      } finally {
        await mcp.close();
      }

      const path = join(local.directory, 'synthetic-goal-plan.json');
      const exportPlan = runtimeProcess(local.env, [
        'goals',
        'propose',
        '--currency',
        'MXN',
        '--start-month',
        startMonth,
        '--monthly-floor-minor',
        '25000',
        '--plan-out',
        path,
      ]);

      try {
        await exportPlan.success();
      } finally {
        exportPlan.child.kill();
      }

      const apply = local.command(['apply', '--plan', path]);

      try {
        await apply.respond('Press Enter to continue or type q to cancel. ', '');

        await apply.respond('Apply this plan? [y/N] ', 'y');

        await apply.success();

        expect(apply.output()).toContain(`Observed ${previous.start} to ${previous.end}`);
        expect(apply.output()).toContain('Selected monthly floor MXN 250.00');
        expect(apply.output()).toContain('Target-date shortfall MXN 750.00');
        expect(apply.output()).toContain('Estimates assume no new borrowing.');

        await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        apply.child.kill();
      }

      // Reopen with the paired membership so the signed pull includes the runtime's writes.
      await page.goto(personalUrl);

      const vault = page.getByRole('region', { name: 'Vault', exact: true });

      await vault.getByLabel('Local unlock PIN', { exact: true }).fill(browserPin);

      await completeVaultPull(page, () => vault.getByRole('button', { name: 'Open with PIN', exact: true }).click());

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      const budgets = page.getByRole('region', { name: 'Budget plan' });
      const line = budgets
        .getByRole('list', { name: 'Budget lines' })
        .getByRole('listitem')
        .filter({
          has: page.getByRole('heading', { name: `Contribution for ${goal}`, exact: true }),
        });

      await expect(line.locator('dd')).toHaveText(['MXN 0.00', 'MXN 0.00', 'MXN 0.00', 'MXN 0.00 of MXN 1,000.00']);

      await setLedgerDay(page, next.start);

      await expect(line.locator('dd')).toHaveText(['MXN 250.00', 'MXN 0.00', 'MXN 250.00', 'MXN 0.00 of MXN 1,000.00']);

      const movements = page.getByRole('region', { name: 'Movements', exact: true });

      await movements.getByLabel('Movement type', { exact: true }).first().selectOption('transfer');

      await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${checking} (MXN)` });

      await movements.getByLabel('Destination account', { exact: true }).selectOption({ label: `${savings} (MXN)` });

      await movements.getByLabel('Savings goal', { exact: true }).selectOption({ label: goal });

      await movements.getByLabel('Date', { exact: true }).fill(next.start);

      await movements.getByLabel('Amount', { exact: true }).fill('100.00');

      await movements.getByRole('button', { name: 'Save movement', exact: true }).click();

      await expect(movements.getByRole('status')).toHaveText('Movement saved.');

      await expect(line.locator('dd')).toHaveText([
        'MXN 250.00',
        'MXN 100.00',
        'MXN 150.00',
        'MXN 100.00 of MXN 1,000.00',
      ]);

      await expect(vaultSync(page)).toHaveText('Your data is synced');
    } finally {
      await local.stop();
    }
  },
);
