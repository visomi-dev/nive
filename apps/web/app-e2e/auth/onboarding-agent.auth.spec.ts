import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Page } from '@playwright/test';
import { z } from 'zod';

import { expect, register, test } from './support/fixtures';
import { completeVaultPull, setLedgerDay, vaultSync } from './support/ledger';
import { connectRuntimeMcp, reviewRuntimeTransactionPlan, runtime, runtimeProcess } from './support/runtime';
import { completeShortPin } from './support/short-signup';
import { completeGuidedPinSetup, finishWithoutHousehold, resumeLegacyWelcome } from './support/welcome';

const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });

test(
  'links an agent in Welcome and detects the budget it builds',
  { tag: '@onboarding-agent' },
  async ({ page, baseURL }) => {
    const local = await runtime(baseURL!, { publishedBundle: process.env['VIS331_PUBLISHED_MCP_BUNDLE'] });

    try {
      await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      const email = await register(page);

      await completeShortPin(page, 'en');

      await expect(heading(page, 'Your plan')).toBeFocused();

      await setLedgerDay(page, '2026-12-14');

      await page.getByText('Every month', { exact: true }).click();

      await page.getByRole('button', { name: /With my AI assistant/ }).click();

      await expect(heading(page, 'Connect your assistant')).toBeFocused();

      await expect(page.locator('[data-vault-recovery-words]')).toHaveCount(0);

      await expect(page).toHaveURL('/en/welcome');

      const setup = page.getByRole('group', { name: 'Which AI assistant do you use?' });
      const command = page.getByRole('region', { name: 'Copy setup command' });
      const config = page.getByRole('region', { name: 'Copy connection settings' });

      await expect(setup.getByRole('radio', { name: 'Claude Code' })).toBeChecked();

      await expect(command).toHaveText('claude mcp add nive -- npx -y @gonive/mcp');

      await setup.getByRole('radio', { name: 'Claude Code' }).focus();

      await page.keyboard.press('ArrowRight');

      await expect(setup.getByRole('radio', { name: 'Codex' })).toBeChecked();

      await expect(command).toHaveText('codex mcp add nive -- npx -y @gonive/mcp');

      await setup.getByRole('radio', { name: 'Claude Desktop' }).check();

      await expect(page.getByText(/In Claude Desktop, open Settings/)).toBeVisible();

      await expect(page.getByRole('link', { name: 'Download the Nive extension' })).toHaveCount(0);

      await expect(config).toBeVisible();

      await setup.getByRole('radio', { name: 'Other compatible assistants (MCP)' }).check();

      const configText = await config.innerText();

      expect(JSON.parse(configText)).toEqual({
        mcpServers: { nive: { command: 'npx', args: ['-y', '@gonive/mcp'] } },
      });

      await link(page, 'Get a pairing code').click();

      await expect(heading(page, 'Sign in with your AI assistant')).toBeFocused();

      await expect(page.getByRole('region', { name: 'Copy sign-in command' })).toHaveText(
        `npx -y @gonive/mcp login --email '${email}'`,
      );

      const login = runtimeProcess(local.env, ['login', '--email', email]);

      try {
        await expect.poll(() => /^Approve at: .+$/m.test(login.output())).toBe(true);

        const request = /^Approve at: (.+)$/m.exec(login.output())![1];
        const code = /^Pairing code: (\d{6})$/m.exec(login.output())![1];

        await page.getByLabel('Approval link', { exact: true }).fill(request);

        await button(page, 'Review request').click();

        await expect(page).toHaveURL(/\/welcome\?requestId=/);

        await expect(page.getByText('Step 0 of 0', { exact: true })).toHaveCount(0);

        const [review] = await Promise.all([page.waitForEvent('popup'), link(page, 'Review request').click()]);

        await review.getByLabel('Pairing code', { exact: true }).fill(code);

        await button(review, 'Approve request').click();

        await login.success();

        await review.close();
      } finally {
        login.child.kill();
      }

      const joinHeading = heading(page, 'Connect your AI assistant to Nive');

      await expect(joinHeading).toBeFocused({ timeout: 35_000 });

      await expect(page.getByRole('region', { name: 'Copy the command to connect your assistant' })).toHaveText(
        'npx -y @gonive/mcp join',
      );

      const joinVault = local.command(['join']);

      try {
        await joinVault.respond('New vault PIN: ', '208146');

        await joinVault.respond('Confirm new vault PIN: ', '208146');

        await expect.poll(() => /^Approve at: .+$/m.test(joinVault.output())).toBe(true);

        const code = /^Vault pairing code: (\d{8})$/m.exec(joinVault.output())![1];

        await link(page, 'Link a device').click();

        await link(page, 'Review request').click();

        await page.getByLabel('Pairing code', { exact: true }).fill(code);

        await page.getByLabel('Your PIN', { exact: true }).fill('048261');

        await button(page, 'Approve this device').click();

        await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible({ timeout: 45_000 });

        await joinVault.success();
      } finally {
        joinVault.child.kill();
      }

      await link(page, 'Home').first().click();

      await expect(page).toHaveURL('/en/home');

      await link(page, 'Resume setup').click();

      await expect(heading(page, 'Your AI assistant is connected')).toBeFocused({ timeout: 35_000 });

      await expect(page.getByRole('region', { name: 'Copy text for your assistant', exact: true })).toContainText(
        'a budget from my statements',
      );

      await button(page, 'Check for your plan').click();

      const waiting = heading(page, 'Your assistant is putting your plan together');
      const prompt = page.getByRole('region', { name: 'Copy text for your assistant', exact: true });

      await expect(waiting).toBeFocused();

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      await expect(prompt).toContainText('a budget from my statements');

      await expect(prompt).toContainText('from my statements');

      await expect(prompt).toContainText('nive_bootstrap');

      await expect(prompt).toContainText('nive_prepare_import');

      await expect(prompt).toContainText('nive_apply_plan');

      await expect(prompt).toContainText('wait for my approval');

      await expect(prompt).not.toContainText(/[0-9$]/);

      const plan = join(local.directory, 'guided-plan.json');
      const promptText = await prompt.innerText();

      await writeFile(
        plan,
        JSON.stringify({
          accounts: [{ name: 'Synthetic checking', currency: 'MXN', openingMinor: '42500' }],
          transactions: [],
          budgets: [
            {
              account: 'Synthetic checking',
              month: '2026-12',
              category: 'Groceries',
              limitMinor: '743250',
              basisMonths: [],
            },
          ],
        }),
        { mode: 0o600 },
      );

      const decline = local.command(['bootstrap', '--plan', plan]);

      try {
        await decline.respond('Apply this plan? [y/N] ', 'n');

        await decline.success();

        expect(decline.output()).toContain('Plan declined.');
      } finally {
        decline.child.kill();
      }

      await expect(waiting).toBeVisible();

      await expect(page.getByRole('status').filter({ hasText: 'Waiting for your plan to sync.' })).toBeVisible();

      await expect(button(page, 'Check progress')).toBeEnabled();

      await page.reload();

      await expect(heading(page, 'Unlock your vault')).toBeFocused({ timeout: 35_000 });

      await page.getByLabel('Your PIN', { exact: true }).fill('048261');

      await button(page, 'Unlock with PIN').click();

      await expect(waiting).toBeFocused();

      await expect(prompt).toHaveText(promptText);

      const approve = local.command(['bootstrap', '--plan', plan]);

      try {
        await completeVaultPull(page, async () => {
          await approve.respond('Apply this plan? [y/N] ', 'y');

          await approve.success();
        });

        expect(approve.output()).toContain('Plan applied.');
      } finally {
        approve.child.kill();
      }

      await expect(page).toHaveURL('/en/home');

      await page.getByRole('navigation').getByRole('link', { name: 'Personal', exact: true }).click();

      const budget = page
        .locator('app-personal-budgets')
        .getByRole('listitem')
        .filter({
          has: heading(page, 'Groceries'),
        });

      await expect(budget).toHaveCount(1);

      await expect(budget.locator('dd')).toHaveText(['MXN 7,432.50', 'MXN 0.00', 'MXN 0.00', 'MXN 7,432.50']);

      const mcp = await connectRuntimeMcp(local.env);

      try {
        const state = await mcp.call('nive_list_accounts');
        const { data } = z
          .object({
            status: z.literal('ok'),
            data: z.object({ accounts: z.array(z.object({ id: z.uuid(), name: z.string() })) }),
          })
          .parse(state.structuredContent);
        const account = data.accounts.find(({ name }) => name === 'Synthetic checking');

        expect(account).toBeDefined();

        const entry = await mcp.call('nive_add_transaction', {
          requestId: crypto.randomUUID(),
          movement: {
            kind: 'expense',
            accountId: account!.id,
            date: '2026-12-14',
            amountMinor: '8500',
            note: 'Synthetic groceries',
          },
          category: 'Groceries',
        });
        const exported = z.object({ status: z.literal('exported'), path: z.string() }).parse(entry.structuredContent);

        await expect(reviewRuntimeTransactionPlan(local, exported.path, 'y')).resolves.toMatchObject({
          status: 'applied',
        });

        await expect(budget.locator('dd')).toHaveText(['MXN 7,432.50', 'MXN 85.00', 'MXN 0.00', 'MXN 7,347.50']);
      } finally {
        await mcp.close();
      }
    } finally {
      await local.stop();
    }
  },
);

test(
  'asks for savings terms after switching from the agent to the web',
  { tag: '@onboarding-agent' },
  async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await register(page);

    await resumeLegacyWelcome(page);

    await page.getByRole('radio', { name: 'Save for something', exact: true }).check();

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    await page.getByRole('radio', { name: 'With my AI assistant', exact: true }).check();

    await button(page, 'Continue').click();

    await expect(heading(page, 'Create your vault')).toBeFocused();

    await expect(page.getByRole('textbox', { name: 'Savings target (MXN)', exact: true })).toHaveCount(0);

    await completeGuidedPinSetup(page);

    await expect(heading(page, 'Connect your assistant')).toBeFocused();

    await button(page, 'Set up on the web').click();

    await expect(heading(page, 'How much will you save?')).toBeFocused();

    await expect(page.getByText('Step 4 of 7', { exact: true })).toBeVisible();

    await page.getByRole('textbox', { name: 'Savings target (MXN)', exact: true }).fill('4321.23');

    await button(page, 'Continue').click();

    await expect(heading(page, 'When do you want to reach your goal?')).toBeFocused();

    await button(page, 'Back').click();

    await expect(page.getByRole('textbox', { name: 'Savings target (MXN)', exact: true })).toHaveValue('4321.23');
  },
);

test(
  'creates a PIN vault and returns to Personal to add the first movement on the web',
  { tag: '@onboarding-agent' },
  async ({ page }) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await register(page);

    await page.goto('/en/personal?setup=web');

    await expect(page).toHaveURL(
      (url) => url.pathname === '/en/welcome' && url.searchParams.get('returnTo') === '/personal?setup=web',
    );

    await expect(heading(page, 'What do you want to tackle first?')).toBeFocused();

    for (const step of [
      'How often do you get paid?',
      'How do you want to start?',
      'How much do you want to spend each month?',
      'Create your vault',
    ]) {
      await button(page, 'Continue').click();

      await expect(heading(page, step)).toBeFocused();
    }

    await completeGuidedPinSetup(page);

    await finishWithoutHousehold(page);

    await expect(heading(page, 'Your budget is ready')).toBeFocused();

    await button(page, 'Open personal finances').click();

    await expect(page).toHaveURL('/en/personal?setup=web');

    await expect(heading(page, 'Add your first movement')).toBeFocused();

    const movements = page.getByRole('region', { name: 'Movements', exact: true });
    const editor = movements.locator('app-movement-editor');
    const source = editor.getByLabel('Source account', { exact: true });

    await expect(source.getByRole('option', { name: 'Main account (MXN)', exact: true })).toHaveCount(1);

    await editor.getByLabel('Movement type', { exact: true }).selectOption('income');

    await source.selectOption({ label: 'Main account (MXN)' });

    await editor.getByLabel('Amount', { exact: true }).fill('25');

    await editor.getByLabel('Note', { exact: true }).fill('Synthetic first movement');

    await editor.getByRole('button', { name: 'Save movement', exact: true }).click();

    await expect(page).toHaveURL('/en/personal');

    await expect(movements.getByRole('listitem').filter({ hasText: 'Synthetic first movement' })).toHaveCount(1);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });

    await expect(accounts.getByText('Main account · MXN 25.00', { exact: true })).toBeVisible();

    await completeVaultPull(page, () => page.getByRole('link', { name: 'Home', exact: true }).first().click());

    await expect(heading(page, 'Home')).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await expect(link(page, 'Link your AI assistant')).toHaveCount(0);
  },
);

test('keeps the direct assistant route at a narrow desktop width', { tag: '@onboarding-agent' }, async ({ page }) => {
  await register(page);

  await completeShortPin(page, 'en');

  await page.setViewportSize({ width: 650, height: 850 });

  const path = '/en/welcome/agent?source=desktop';

  await page.goto(path);

  await expect(heading(page, 'Welcome back')).toBeVisible();

  await expect(page.getByRole('navigation', { name: 'Primary navigation', exact: true })).toHaveCount(0);

  await page.getByRole('main').getByLabel('Your PIN', { exact: true }).fill('048261');

  await expect(heading(page, 'Connect your assistant')).toBeVisible();

  await expect(page).toHaveURL(path);
});
