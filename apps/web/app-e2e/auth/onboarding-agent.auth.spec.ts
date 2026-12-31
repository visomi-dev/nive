import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Page } from '@playwright/test';
import { z } from 'zod';

import { openOverviewShortcuts } from './support/more-options';
import { expectStackedActions } from './support/action-layout';
import { beginApproval } from './support/change-confirmation';
import {
  authClientHeaders,
  copyAccountPasskey,
  createAccountPasskey,
  expect,
  register,
  surfacePath,
  test,
  virtualPasskey,
  waitForRequestWindow,
} from './support/fixtures';
import { completeVaultPull, personalTopic, setLedgerDay, vaultSync } from './support/ledger';
import { reviewRuntimeTransactionPlan } from './support/runtime';
import { completeShortPin } from './support/short-signup';
import { completeGuidedPinSetup, finishWithoutHousehold, resumeLegacyWelcome } from './support/welcome';

const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });

async function unlockAgentVault(page: Page) {
  const unlock = page.getByLabel('Your PIN', { exact: true });

  await expect(unlock).toBeVisible();

  await unlock.fill('048261');

  await button(page, 'Unlock with PIN').click();
}

async function prepareAgentVault(page: Page, browserName: string) {
  if (browserName !== 'chromium') {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    const email = await register(page);

    await completeShortPin(page, 'en');

    return { email, verify: async () => undefined };
  }

  const keys = await virtualPasskey(page);
  const email = await register(page);

  await completeShortPin(page, 'en');

  await createAccountPasskey(page, email, '/welcome');

  const accountPage = await page.context().newPage();

  try {
    const accountKeys = await virtualPasskey(accountPage);

    await copyAccountPasskey(keys, accountKeys);

    await accountPage.goto(surfacePath('vault', '/app/en/passkey/sign-in?signedOut=1&returnTo=%2Faccount'));

    await button(accountPage, 'Sign in').click();

    await expect(accountPage).toHaveURL(surfacePath('app', '/app/en/account'));
  } finally {
    await accountPage.close();
  }

  await page.reload();

  await unlockAgentVault(page);

  return {
    email,
    verify: async () => {
      await expect(keys.credentialIds()).resolves.toHaveLength(1);
    },
  };
}

test(
  'links an agent in Welcome and detects the budget it builds',
  { tag: '@onboarding-agent' },
  async ({ page, baseURL, browserName, runtime }) => {
    test.slow();

    const local = await runtime(baseURL!, { publishedBundle: process.env['VIS331_PUBLISHED_MCP_BUNDLE'] });

    const { email, verify } = await prepareAgentVault(page, browserName);

    await expect(heading(page, 'Your plan')).toBeFocused();

    await setLedgerDay(page, '2026-12-14');

    await page.getByText('Every month', { exact: true }).click();

    await page.getByRole('button', { name: /With my AI assistant/ }).click();

    await expect(heading(page, 'Connect your assistant')).toBeFocused();

    await expect(page.locator('[data-vault-recovery-words]')).toHaveCount(0);

    await expect(page).toHaveURL('/app/en/welcome');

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

    const login = local.process(['login', '--email', email]);

    try {
      await expect.poll(() => /^Approve at: .+$/m.test(login.output())).toBe(true);

      const request = /^Approve at: (.+)$/m.exec(login.output())![1];
      const code = /^Pairing code: (\d{6})$/m.exec(login.output())![1];

      await link(page, 'I have the account code').click();

      await expect(heading(page, 'Open the account request')).toBeFocused();

      await expect(page).toHaveURL('/app/en/welcome?signIn=2');

      await expect(page.getByText('Step 3 of 6', { exact: true })).toBeVisible();

      await page.getByLabel('Approval link', { exact: true }).fill(request);

      const reviewButton = button(page, 'Review request');

      await expect(reviewButton).toHaveCount(1);

      await expect(link(page, 'Review request')).toHaveCount(0);

      const [review] = await Promise.all([page.waitForEvent('popup'), reviewButton.click()]);

      await beginApproval(review, { email });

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

    await waitForRequestWindow(29);

    const joinVault = local.command(['join']);

    try {
      await joinVault.respond('New vault PIN: ', '208146');

      await joinVault.respond('Confirm new vault PIN: ', '208146');

      await joinVault.approvalUrl();

      const code = /^Vault pairing code: (\d{8})$/m.exec(joinVault.output())![1];

      await expect(heading(page, 'Open the vault request')).toBeFocused({ timeout: 35_000 });

      const openVaultRequest = page
        .locator('app-agent-setup')
        .getByRole('link', { name: 'Review request', exact: true });

      await expect(openVaultRequest).toHaveCount(1);

      await expect(
        page.locator('app-vault-sync-indicator').getByRole('link', { name: 'Review request', exact: true }),
      ).toHaveCount(0);

      await openVaultRequest.click();

      await expect(heading(page, 'Approve access to your vault')).toBeFocused();

      await expect(page).toHaveURL(
        (url) => url.pathname === '/app/en/welcome' && [...url.searchParams.keys()].join() === 'requestId',
      );

      await page.getByLabel('Pairing code', { exact: true }).fill(code);

      await page.getByLabel('Your PIN', { exact: true }).fill('048261');

      await button(page, 'Approve this device').click();

      await joinVault.success();

      expect(joinVault.output().includes('Vault joined and unlocked.')).toBe(true);

      await expect(heading(page, 'Your assistant is ready')).toBeVisible({ timeout: 35_000 });
    } finally {
      joinVault.child.kill();
    }

    await link(page, 'Go to Home').click();

    await expect(page).toHaveURL('/app/en/home');

    await link(page, 'Continue setup').click();

    await expect(heading(page, 'Your assistant is ready')).toBeFocused({ timeout: 35_000 });

    await expect(page.getByText('Some changes need your approval in the terminal.')).toBeVisible();

    await expect(page.getByText(/How much did I spend this month/)).toBeVisible();

    const reviewPlan = await button(page, 'Check for your plan').boundingBox();
    const goHome = await link(page, 'Go to Home').boundingBox();

    expect(goHome!.y).toBeGreaterThanOrEqual(reviewPlan!.y + reviewPlan!.height);

    await expectStackedActions([button(page, 'Check for your plan')], { quiet: [link(page, 'Go to Home')] });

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
    const oldCheckpoint = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((candidate) => candidate.startsWith('nive:g1:nive:welcome:'))!;

      return { key, value: localStorage.getItem(key)! };
    });

    await writeFile(
      plan,
      JSON.stringify({
        accounts: [{ name: 'Synthetic checking', currency: 'MXN', openingMinor: '42500' }],
        transactions: [],
        budgets: [
          {
            account: 'Synthetic checking',
            periodKind: 'biweekly',
            periodStart: '2026-12-01',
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

    await expect(page.getByText('Waiting for your plan to sync.', { exact: true })).toBeVisible();

    await expect(button(page, 'Check progress')).toBeEnabled();

    await expectStackedActions([button(page, 'Check progress')], {
      quiet: [button(page, 'Back'), button(page, 'Go to Home')],
    });

    await waitForRequestWindow(23);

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

    await expect(page).toHaveURL('/app/en/home');

    const balance = page.getByText('Left to spend $7,432.50', { exact: true });

    await expect(balance).toBeVisible();

    await expect(link(page, 'Continue setup')).toHaveCount(0);

    await page.setExtraHTTPHeaders(authClientHeaders());

    await page.getByRole('navigation').getByRole('link', { name: 'Personal', exact: true }).click();

    const overviewMenu = await openOverviewShortcuts(page, 'personal');

    await overviewMenu.getByRole('link', { name: 'Budget', exact: true }).click();

    const category = page
      .getByRole('list', { name: 'Budget lines' })
      .getByRole('listitem')
      .filter({ has: page.getByText('Groceries', { exact: true }) });

    await expect(category).toHaveCount(1);

    await category.getByRole('link').click();

    const budget = page.getByRole('region', { name: 'Groceries', exact: true });

    await expect(budget.locator('dd')).toHaveText(['$7,432.50', '$0']);

    await expect(budget.locator('.workspace-summary-amount')).toHaveText('$7,432.50');

    const mcp = await local.connectMcp();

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

      await completeVaultPull(page, async () => {
        await expect(reviewRuntimeTransactionPlan(local, exported.path, 'y')).resolves.toMatchObject({
          status: 'applied',
        });
      });

      await expect(budget.locator('dd')).toHaveText(['$7,432.50', '$85'], { timeout: 35_000 });

      await expect(budget.locator('.workspace-summary-amount')).toHaveText('$7,347.50');

      await page.evaluate(({ key, value }) => localStorage.setItem(key, value), oldCheckpoint);

      await page.getByRole('navigation').getByRole('link', { name: 'Home', exact: true }).click();

      await expect(page.getByText('Left to spend $7,347.50', { exact: true })).toBeVisible();

      await expect(link(page, 'Continue setup')).toHaveCount(0);

      await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), oldCheckpoint.key)).toBeNull();

      await verify();
    } finally {
      await mcp.close();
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

    await expect(page.getByText('Step 4 of 8', { exact: true })).toBeVisible();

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

    await page.goto('/app/en/personal?setup=web');

    await expect(page).toHaveURL(
      (url) => url.pathname === '/app/en/welcome' && url.searchParams.get('returnTo') === '/personal?setup=web',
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

    await expect(page).toHaveURL('/app/en/personal?setup=web');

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

    await expect(page).toHaveURL('/app/en/personal');

    await personalTopic(page, 'movements');

    await expect(movements.locator('[data-movement-row]').filter({ hasText: 'Synthetic first movement' })).toHaveCount(
      1,
    );

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await personalTopic(page, 'accounts');

    const accounts = page.locator('app-personal-accounts').getByRole('region', { name: 'Accounts', exact: true });

    await expect(accounts.getByRole('link', { name: /Main account/ })).toContainText('$25');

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

  const path = '/app/en/welcome/agent?source=desktop';

  await page.goto(path);

  await expect(heading(page, 'Welcome back')).toBeVisible();

  await expect(page.getByRole('navigation', { name: 'Primary navigation', exact: true })).toHaveCount(0);

  await page.getByRole('main').getByLabel('Your PIN', { exact: true }).fill('048261');

  await expect(heading(page, 'Connect your assistant')).toBeVisible();

  await expect(page).toHaveURL(path);

  await link(page, 'Get a pairing code').click();

  await link(page, 'I have the account code').click();

  const resume = page.url();
  const context = page.context();

  await page.close();

  const reopened = await context.newPage();

  try {
    await reopened.goto(resume);

    await expect(heading(reopened, 'Welcome back')).toBeVisible();

    await reopened.getByRole('main').getByLabel('Your PIN', { exact: true }).fill('048261');

    await expect(heading(reopened, 'Open the account request')).toBeVisible();
  } finally {
    await reopened.close();
  }
});
