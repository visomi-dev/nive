import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { budgetPeriodContaining, changePlanSchema, localCalendarDate, nextBudgetPeriod } from '@nive/finance';
import { z } from 'zod';

import { expect, signup, test } from './support/fixtures';
import { completeVaultPull, publishLedgerAccount, setLedgerDay, setupPersonalVault, vaultSync } from './support/ledger';
import { approveRuntimeAccount, connectRuntimeMcp, joinRuntimeVault, runtime, runtimeProcess } from './support/runtime';

const browserPin = '048261';
const checking = 'Synthetic checking';
const card = 'Synthetic card';
const loan = 'Synthetic loan';

test.use({ actionTimeout: 15_000, timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone });

test(
  'approves a payoff plan and counts a recorded transfer on its booking date',
  { tag: ['@runtime', '@personal'] },
  async ({ page, baseURL }) => {
    test.slow();

    const local = await runtime(baseURL!);
    let mcp: Awaited<ReturnType<typeof connectRuntimeMcp>> | undefined;

    try {
      await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      const email = await signup(page);

      await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

      await setupPersonalVault(page, 'pin', browserPin);

      await publishLedgerAccount(page, checking);

      const personalUrl = page.url();
      const approval = await page.context().newPage();

      try {
        await approveRuntimeAccount(approval, local.env, email);
      } finally {
        await approval.close();
      }

      await joinRuntimeVault(page, local, '759206', browserPin);

      const prompts: string[] = [];
      let approve = true;

      const connected = await connectRuntimeMcp(local.env, (message) => {
        prompts.push(message);

        return { action: approve ? 'accept' : 'decline' };
      });

      mcp = connected;

      const seed = changePlanSchema.parse({
        requestId: crypto.randomUUID(),
        operations: [
          {
            kind: 'add_account',
            account: {
              name: card,
              currency: 'MXN',
              openingMinor: '-10000',
              profile: {
                kind: 'debt',
                subtype: 'credit_card',
                annualRateBps: 1200,
                paymentDay: 31,
                statementCutDay: 20,
                minimumPaymentMinor: '1000',
              },
            },
          },
          {
            kind: 'add_account',
            account: {
              name: loan,
              currency: 'MXN',
              openingMinor: '-8000',
              profile: {
                kind: 'debt',
                subtype: 'fixed_loan',
                annualRateBps: 0,
                paymentDay: 15,
                fixedPaymentMinor: '2000',
              },
            },
          },
        ],
      });

      await expect(connected.call('nive_apply_plan', { plan: seed })).resolves.toMatchObject({
        structuredContent: { status: 'applied' },
      });

      await expect(connected.call('nive_list_debts')).resolves.toMatchObject({
        structuredContent: {
          status: 'ok',
          data: {
            debts: expect.arrayContaining([
              expect.objectContaining({ accountName: card, owedMinor: '10000' }),
              expect.objectContaining({ accountName: loan, owedMinor: '8000' }),
            ]),
          },
        },
      });

      const today = localCalendarDate();
      const next = nextBudgetPeriod(budgetPeriodContaining('monthly', today));
      const month = next.start.slice(0, 7);
      const proposal = await connected.call('nive_propose_debt_plan', {
        currency: 'MXN',
        monthlyCapMinor: '6000',
        strategy: 'avalanche',
        startMonth: month,
      });
      const {
        data: { plan },
      } = z.object({ data: z.object({ plan: changePlanSchema }) }).parse(proposal.structuredContent);

      const path = join(local.directory, 'synthetic-debt-plan.json');
      const exported = runtimeProcess(local.env, [
        'debt',
        'propose',
        '--currency',
        'MXN',
        '--monthly-cap-minor',
        '6000',
        '--strategy',
        'avalanche',
        '--start-month',
        month,
        '--plan-out',
        path,
      ]);

      try {
        await exported.success();
      } finally {
        exported.child.kill();
      }

      const contents = await readFile(path, 'utf8');
      const { mode } = await stat(path);
      const { plan: exportedPlan } = z
        .strictObject({ niveExportedPlan: z.literal(1), plan: changePlanSchema })
        .parse(JSON.parse(contents));

      expect(mode & 0o777).toBe(0o600);
      expect(exportedPlan.operations).toEqual(plan.operations);

      const apply = () => connected.call('nive_apply_plan', { plan: exportedPlan });

      approve = false;

      await expect(apply()).resolves.toMatchObject({
        structuredContent: { status: 'decline' },
      });

      await expect(stat(path)).resolves.toBeDefined();

      await expect(connected.call('nive_list_budgets', { month })).resolves.toMatchObject({
        structuredContent: { data: { debtPayments: [] } },
      });

      approve = true;
      const applied = await apply();

      expect(prompts.at(-1)).toContain(`Debt payoff · avalanche · Starts ${month}`);
      expect(prompts.at(-1)).toContain(card);
      expect(prompts.at(-1)).toContain(loan);
      expect(applied.structuredContent).toMatchObject({
        status: 'applied',
        data: { results: [{ debtPlanCurrency: 'MXN' }] },
      });

      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });

      const replay = await apply();

      expect(replay.structuredContent).toEqual(applied.structuredContent);

      // Reopen the browser vault so its signed pull uses the membership installed by pairing.
      await page.goto(personalUrl);

      const vault = page.getByRole('region', { name: 'Vault', exact: true });

      await vault.getByLabel('Local unlock PIN', { exact: true }).fill(browserPin);

      await completeVaultPull(page, () => vault.getByRole('button', { name: 'Open with PIN', exact: true }).click());

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });

      await expect(accounts.getByText(`${checking} · MXN 0.00`, { exact: true })).toBeVisible();

      const budgets = page.getByRole('region', { name: 'Budget plan' });
      const rows = budgets.getByRole('list', { name: 'Budget lines' }).getByRole('listitem');
      const cardRow = rows.filter({
        has: page.getByRole('heading', { name: `Debt payment for ${card}`, exact: true }),
      });
      const loanRow = rows.filter({
        has: page.getByRole('heading', { name: `Debt payment for ${loan}`, exact: true }),
      });

      await expect(rows).toHaveCount(0);

      await budgets.getByRole('button', { name: 'Next period', exact: true }).click();

      await expect(cardRow.locator('dd')).toHaveText(['MXN 40.00', 'MXN 0.00', 'MXN 40.00']);

      await expect(loanRow.locator('dd')).toHaveText(['MXN 20.00', 'MXN 0.00', 'MXN 20.00']);

      const movements = page.getByRole('region', { name: 'Movements', exact: true });

      await movements.getByLabel('Movement type', { exact: true }).first().selectOption('transfer');

      await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${checking} (MXN)` });

      await movements.getByLabel('Destination account', { exact: true }).selectOption({ label: `${card} (MXN)` });

      await movements.getByLabel('Date', { exact: true }).fill(next.start);

      await movements.getByLabel('Amount', { exact: true }).fill('25.00');

      await movements.getByLabel('Note', { exact: true }).fill('Synthetic debt payment');

      await movements.getByRole('button', { name: 'Save movement', exact: true }).click();

      await expect(movements.getByRole('status')).toHaveText('Movement saved.');

      await expect(cardRow.locator('dd')).toHaveText(['MXN 40.00', 'MXN 0.00', 'MXN 40.00']);

      await expect(loanRow.locator('dd')).toHaveText(['MXN 20.00', 'MXN 0.00', 'MXN 20.00']);

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      await expect(connected.call('nive_list_transactions')).resolves.toMatchObject({
        structuredContent: {
          data: { transactions: [{ movement: { kind: 'transfer', date: next.start, amountMinor: '2500' } }] },
        },
      });

      await setLedgerDay(page, next.start);

      await expect(cardRow.locator('dd')).toHaveText(['MXN 40.00', 'MXN 25.00', 'MXN 15.00']);

      await expect(loanRow.locator('dd')).toHaveText(['MXN 20.00', 'MXN 0.00', 'MXN 20.00']);
    } finally {
      try {
        await mcp?.close();
      } finally {
        await local.stop();
      }
    }
  },
);
