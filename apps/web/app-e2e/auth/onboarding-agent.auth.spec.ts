import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Page } from '@playwright/test';

import { expect, register, test } from './support/fixtures';
import { completeVaultPull, setLedgerDay, setupPersonalVault, vaultSync } from './support/ledger';
import { runtime, runtimeProcess } from './support/runtime';

const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });

test(
  'connects an agent in Welcome and waits for approval of the matching budget',
  { tag: '@onboarding-agent' },
  async ({ page, baseURL }) => {
    test.slow();
    const local = await runtime(baseURL!);

    try {
      await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      const email = await register(page);

      await setLedgerDay(page, '2026-12-14');

      await button(page, 'Continue').click();

      await page.getByRole('radio', { name: 'Use my agent', exact: true }).check();

      await button(page, 'Continue').click();

      await expect(heading(page, 'What’s your budget?')).toBeFocused();

      await button(page, 'Continue').click();

      await expect(heading(page, 'Install the runtime')).toBeFocused();

      await expect(page).toHaveURL('/en/welcome');

      await expect(page.getByRole('region', { name: 'Copy MCP configuration' })).toContainText(baseURL!);

      await link(page, 'Sign in to your account').click();

      await expect(heading(page, 'Sign in the agent')).toBeFocused();

      await expect(page.getByRole('region', { name: 'Copy sign-in command' })).toContainText(email);

      const login = runtimeProcess(local.env, ['login', '--email', email]);

      try {
        await expect.poll(() => /^Approve at: .+$/m.test(login.output())).toBe(true);

        const request = /^Approve at: (.+)$/m.exec(login.output())![1];
        const code = /^Pairing code: (\d{6})$/m.exec(login.output())![1];

        await page.getByLabel('Approval link', { exact: true }).fill(request);

        await button(page, 'Review request').click();

        await expect(page).toHaveURL(/\/welcome\?requestId=/);

        const [review] = await Promise.all([page.waitForEvent('popup'), link(page, 'Review request').click()]);

        await review.getByLabel('Pairing code', { exact: true }).fill(code);

        await button(review, 'Approve request').click();

        await login.success();

        await review.close();
      } finally {
        login.child.kill();
      }

      await expect(heading(page, 'Create the vault from the agent')).toBeFocused({ timeout: 35_000 });

      await page.reload();

      await expect(heading(page, 'Create the vault from the agent')).toBeFocused({ timeout: 35_000 });

      await page.goto('/en/home');

      await expect(link(page, 'Resume setup').locator('app-welcome-art')).toBeVisible();

      await link(page, 'Link your agent').click();

      await expect(heading(page, 'Create the vault from the agent')).toBeFocused({ timeout: 35_000 });

      await expect(page).toHaveURL('/en/welcome/agent');

      await page.goto('/en/home');

      await link(page, 'Resume setup').click();

      await expect(page).toHaveURL('/en/welcome');

      await expect(heading(page, 'Create the vault from the agent')).toBeFocused({ timeout: 35_000 });

      const init = local.command(['init', '--recovery', `${local.directory}/recovery.txt`]);

      try {
        await init.respond('New vault PIN: ', '208146');

        await init.respond('Confirm new vault PIN: ', '208146');

        await init.respond('Type saved once the recovery key is safe: ', 'saved');

        await init.success();
      } finally {
        init.child.kill();
      }

      await expect(heading(page, 'Link this browser')).toBeFocused({ timeout: 35_000 });

      await page.getByLabel('Local unlock PIN', { exact: true }).fill('048261');

      await page.getByLabel('Confirm your new PIN', { exact: true }).fill('048261');

      await button(page, 'Request to link with a PIN').click();

      const code = page.getByRole('status', { name: /^Pairing code, / });
      const command = page.getByRole('region', { name: 'Copy browser pairing command' });

      await expect(code).toHaveText(/^\d{4} \d{4}$/);

      await expect(command).toHaveText(/^nive pair --request [a-f0-9-]{36}$/);

      const commandText = await command.innerText();
      const requestId = commandText.trim().split(' ').at(-1)!;
      const pair = local.command(['pair', '--request', requestId]);

      try {
        const pairingCode = await code.innerText();

        await pair.respond('Browser pairing code: ', pairingCode);

        await completeVaultPull(page, async () => {
          await pair.respond('Approve browser pairing request', 'y');

          await pair.success();
        });
      } finally {
        pair.child.kill();
      }

      const waiting = heading(page, 'Wait for your agent’s plan');
      const prompt = page.getByRole('region', { name: 'Copy text for your agent', exact: true });

      await expect(waiting).toBeFocused();

      await expect(vaultSync(page)).toHaveText('Vault synced');

      await expect(prompt).toContainText('nive_bootstrap');

      await expect(prompt).toContainText('Main account');

      await expect(prompt).toContainText('Monthly spending');

      await expect(prompt).toContainText('2026-12');

      const plan = join(local.directory, 'guided-plan.json');
      const promptText = await prompt.innerText();

      await writeFile(plan, promptText.slice(promptText.indexOf('{')), { mode: 0o600 });

      const decline = local.command(['bootstrap', '--plan', plan]);

      try {
        await decline.respond('Apply this plan? [y/N] ', 'n');

        await decline.success();

        expect(decline.output()).toContain('Plan declined.');
      } finally {
        decline.child.kill();
      }

      await expect(waiting).toBeVisible();

      await expect(page.getByText('If you declined the plan, ask your agent to prepare it again.')).toBeVisible();

      await expect(button(page, 'Check progress')).toBeEnabled();

      await page.reload();

      await expect(heading(page, 'Open your vault')).toBeFocused();

      await page.getByLabel('Local unlock PIN', { exact: true }).fill('048261');

      await button(page, 'Open with PIN').click();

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

      await expect(heading(page, 'Your budget is ready')).toBeFocused();

      await button(page, 'Go to Home').click();

      await expect(page).toHaveURL('/en/home');

      await expect(heading(page, 'Monthly spending')).toHaveCount(1);

      await expect(page.getByRole('progressbar', { name: '$0.00 of $12,000.00 MXN spent this month' })).toBeVisible();
    } finally {
      await local.stop();
    }
  },
);

test(
  'keeps the chosen savings terms when falling back from agent setup to the web',
  { tag: '@onboarding-agent' },
  async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await register(page);

    await page.getByRole('radio', { name: 'Save money', exact: true }).check();

    await button(page, 'Continue').click();

    await page.getByRole('radio', { name: 'Use my agent', exact: true }).check();

    await button(page, 'Continue').click();

    await page.getByRole('radio', { name: '3 months', exact: true }).check();

    await page.getByRole('textbox', { name: 'Savings target (MXN)', exact: true }).fill('4321.23');

    await button(page, 'Continue').click();

    await expect(heading(page, 'Install the runtime')).toBeFocused();

    await button(page, 'Set up on the web').click();

    await expect(heading(page, 'How do you want to open your vault?')).toBeFocused();

    await button(page, 'Back').click();

    await expect(page.getByRole('radio', { name: '3 months', exact: true })).toBeChecked();

    await expect(page.getByRole('textbox', { name: 'Savings target (MXN)', exact: true })).toHaveValue('4321.23');
  },
);

test(
  'sets up a PIN vault, the first account and the first movement on the web',
  { tag: '@onboarding-agent' },
  async ({ page }) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await register(page);

    // Exercise the legacy Personal entry directly.
    await page.goto('/en/personal?setup=web');

    await expect(heading(page, 'Set up or open your vault')).toBeFocused();

    await setupPersonalVault(page, 'pin');

    await expect(heading(page, 'Add your first account')).toBeFocused();

    const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });

    await accounts.getByRole('textbox', { name: 'Account name', exact: true }).fill('Synthetic checking');

    await accounts.getByRole('button', { name: 'Add account', exact: true }).click();

    await expect(heading(page, 'Add your first movement')).toBeFocused();

    const movements = page.getByRole('region', { name: 'Movements', exact: true });
    const editor = movements.locator('app-movement-editor');

    await editor.getByLabel('Movement type', { exact: true }).selectOption('income');

    await editor.getByLabel('Source account', { exact: true }).selectOption({ label: 'Synthetic checking (MXN)' });

    await editor.getByLabel('Amount', { exact: true }).fill('25');

    await editor.getByLabel('Note', { exact: true }).fill('Synthetic first movement');

    await editor.getByRole('button', { name: 'Save movement', exact: true }).click();

    await expect(page).toHaveURL('/en/personal');

    await expect(movements.getByRole('listitem').filter({ hasText: 'Synthetic first movement' })).toHaveCount(1);

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await expect(accounts.getByText('Synthetic checking · MXN 25.00', { exact: true })).toBeVisible();

    await completeVaultPull(page, () => page.getByRole('link', { name: 'Home', exact: true }).first().click());

    await expect(heading(page, 'Home')).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await expect(link(page, 'Link your agent')).toHaveCount(0);
  },
);
