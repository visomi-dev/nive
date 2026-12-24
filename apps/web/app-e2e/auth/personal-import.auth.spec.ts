import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  budgetPeriodContaining,
  changePlanSchema,
  localCalendarDate,
  nextBudgetPeriod,
  type ImportRow,
} from '@nive/finance';
import { workspaceRoot } from '@nx/devkit';
import type { Page } from '@playwright/test';
import { z } from 'zod';

import { expect, expireSession, passkeySignup, signup, test, virtualPasskey } from './support/fixtures';
import { openLocalImporter, writeRuntimeCsv } from './support/import';
import { completeVaultPull, publishLedgerAccount, setLedgerDay, setupPersonalVault, vaultSync } from './support/ledger';
import { approveRuntimeAccount, connectRuntimeMcp, joinRuntimeVault, runtime } from './support/runtime';

const pin = '048261';
const importUnlockMethod = (browser: string) => (browser === 'chromium' ? 'passkey' : 'pin');

test(
  'imports both statement sides as one debt payment and replays them across browser and runtime',
  {
    tag: ['@personal-import', '@runtime'],
  },
  async ({ page, baseURL }) => {
    test.slow();
    const local = await runtime(baseURL!);
    let mcp: Awaited<ReturnType<typeof connectRuntimeMcp>> | undefined;

    try {
      await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      const email = await signup(page);

      await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

      const checking = 'Synthetic funding';
      const card = 'Synthetic card';

      await setupPersonalVault(page, 'pin', pin);

      await publishLedgerAccount(page, checking);

      await expect(page).toHaveURL(/\/en\/personal$/);

      const personalUrl = page.url();
      const approval = await page.context().newPage();

      try {
        await approveRuntimeAccount(approval, local.env, email);
      } finally {
        await approval.close();
      }

      await joinRuntimeVault(page, local, '759206', pin);

      const prompts: string[] = [];
      const connected = await connectRuntimeMcp(local.env, (message) => {
        prompts.push(message);

        return { action: 'accept' };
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
                annualRateBps: 0,
                minimumPaymentMinor: '1000',
                paymentDay: 15,
                statementCutDay: 20,
              },
            },
          },
        ],
      });

      await expect(connected.call('nive_apply_plan', { plan: seed })).resolves.toMatchObject({
        structuredContent: { status: 'applied' },
      });

      const next = nextBudgetPeriod(budgetPeriodContaining('monthly', localCalendarDate()));
      const month = next.start.slice(0, 7);
      const proposal = await connected.call('nive_propose_debt_plan', {
        currency: 'MXN',
        monthlyCapMinor: '1500',
        strategy: 'avalanche',
        startMonth: month,
      });
      const {
        data: { plan },
      } = z.object({ data: z.object({ plan: changePlanSchema }) }).parse(proposal.structuredContent);

      await expect(connected.call('nive_apply_plan', { plan })).resolves.toMatchObject({
        structuredContent: { status: 'applied' },
      });

      await page.goto(personalUrl);

      const pinField = page.getByRole('region', { name: 'Welcome back' }).getByLabel('Your PIN', { exact: true });

      await completeVaultPull(page, () => pinField.fill(pin));

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      await setLedgerDay(page, next.start);

      const accounts = await connected.call('nive_list_accounts');
      const { data } = z
        .object({ data: z.object({ accounts: z.array(z.object({ id: z.uuid(), name: z.string() })) }) })
        .parse(accounts.structuredContent);
      const fundingId = data.accounts.find(({ name }) => name === checking)!.id;
      const cardId = data.accounts.find(({ name }) => name === card)!.id;
      const debit: ImportRow = {
        kind: 'expense',
        date: next.start,
        amountMinor: '725',
        currency: 'MXN',
        note: 'Synthetic payment debit',
        category: null,
        needsReview: false,
        source: { format: 'csv', row: 2, reference: 'FUNDING-1' },
      };
      const credit: ImportRow = {
        ...debit,
        kind: 'income',
        date: `${month}-03`,
        note: 'Synthetic card credit',
        source: { ...debit.source, reference: 'CARD-1' },
      };
      const debitFile = join(local.directory, 'funding.csv');
      const creditFile = join(local.directory, 'card.csv');
      const debitInput = await writeRuntimeCsv(debitFile, fundingId, [debit]);
      const creditInput = await writeRuntimeCsv(creditFile, cardId, [credit]);
      const importer = page.locator('app-local-import');
      const review = importer.locator('app-import-review');
      const upload = async (path: string) => {
        await importer.locator('input[type=file]').setInputFiles(path);

        await importer.getByRole('button', { name: 'Review assigned rows' }).click();
      };
      const selectTransfer = async (statement: string, side: 'debit' | 'credit', other: string) => {
        await review
          .getByRole('combobox', { name: 'Account', exact: true })
          .selectOption({ label: `${statement} (MXN)` });

        await review.getByRole('combobox', { name: 'Movement type', exact: true }).selectOption('transfer');

        await review.getByRole('combobox', { name: 'Debit or credit', exact: true }).selectOption(side);

        await review
          .getByRole('combobox', { name: 'Other account', exact: true })
          .selectOption({ label: `${other} (MXN)` });
      };
      const save = async () => {
        await review.getByRole('button', { name: 'Review exact values' }).click();

        await expect(review.locator('li').filter({ hasText: `${checking} → ${card}` })).toHaveCount(1);

        await completeVaultPull(page, () => review.getByRole('button', { name: 'Approve and save import' }).click());

        await expect(vaultSync(page)).toHaveText('Your data is synced');
      };

      const disclosure = importer.locator('details');

      await disclosure.locator(':scope > summary').press('Enter');

      await expect(disclosure).toHaveJSProperty('open', true);

      await expect(importer.getByLabel('Local file', { exact: true })).toHaveAccessibleDescription(
        'Bank statement (CSV or XLSX) or invoice (XML)',
      );

      await upload(debitFile);

      await selectTransfer(checking, 'debit', card);

      await expect(review.getByRole('radio', { name: 'Add movement' })).toBeChecked();

      await save();

      await upload(creditFile);

      await selectTransfer(card, 'credit', checking);

      const link = review.getByRole('radio', {
        name: /Link to transaction.*Synthetic payment debit.*Synthetic funding → Synthetic card/,
      });

      await expect(link).toBeVisible();

      await expect(review.getByRole('radio', { checked: true })).toHaveCount(0);

      await link.check();

      await save();

      for (const path of [debitFile, creditFile]) {
        await upload(path);

        await expect(review.getByText(/Already imported/)).toBeVisible();

        await expect(review.getByRole('radio')).toHaveCount(0);

        await expect(review.getByRole('button', { name: 'Approve and save import' })).toBeDisabled();

        await review.getByRole('button', { name: 'Reject plan' }).click();
      }

      const replay = {
        requestId: crypto.randomUUID(),
        groups: [
          {
            ...debitInput.groups[0],
            rows: [
              {
                ...debitInput.groups[0].rows[0],
                kind: 'transfer',
                transfer: { side: 'debit', counterpartyAccountId: cardId },
              },
            ],
          },
          {
            ...creditInput.groups[0],
            rows: [
              {
                ...creditInput.groups[0].rows[0],
                kind: 'transfer',
                transfer: { side: 'credit', counterpartyAccountId: fundingId },
              },
            ],
          },
        ],
      };

      await expect(connected.call('nive_prepare_import', replay)).resolves.toMatchObject({
        structuredContent: { status: 'already_applied' },
      });

      expect(prompts.at(-1)).toContain('Post 0 · Link 0 · Skip 0 · Replay 2');

      await expect(connected.call('nive_prepare_import', replay)).resolves.toMatchObject({
        structuredContent: { status: 'already_applied' },
      });

      await expect(connected.call('nive_preview_file', { path: debitFile })).resolves.toMatchObject({
        structuredContent: {
          format: 'csv',
          tables: [{ headers: ['date', 'kind', 'amount', 'currency', 'note', 'reference'] }],
          untrusted: { paths: expect.arrayContaining(['/tables/0/headers/0']) },
        },
      });

      await expect(
        connected.call('nive_import_file', {
          requestId: crypto.randomUUID(),
          account: { id: fundingId },
          files: [
            {
              path: debitFile,
              mapping: { date: 0, dateFormat: 'yyyy-mm-dd', kind: 1, amount: 2, currency: 3, note: 4, reference: 5 },
            },
          ],
        }),
      ).resolves.toMatchObject({ structuredContent: { status: 'already_applied' } });

      await expect(connected.call('nive_list_transactions')).resolves.toMatchObject({
        structuredContent: {
          data: {
            transactions: [
              {
                movement: {
                  kind: 'transfer',
                  accountId: fundingId,
                  destinationId: cardId,
                  date: next.start,
                  amountMinor: '725',
                },
              },
            ],
          },
        },
      });

      await expect(connected.call('nive_list_budgets', { month })).resolves.toMatchObject({
        structuredContent: { data: { debtPayments: [{ accountId: cardId, paidMinor: '0', remainingMinor: '1500' }] } },
      });

      const budgets = page.getByRole('region', { name: 'Budget plan' });
      const payment = budgets
        .getByRole('listitem')
        .filter({ has: page.getByRole('heading', { name: `Debt payment for ${card}` }) });

      await expect(payment.locator('dd')).toHaveText(['MXN 15.00', 'MXN 7.25', 'MXN 7.75']);

      await expect(page.getByRole('list', { name: 'Movement list' }).getByRole('listitem')).toHaveCount(1);
    } finally {
      try {
        await mcp?.close();
      } finally {
        await local.stop();
      }
    }
  },
);

async function signUpForImport(page: Page, method: 'passkey' | 'pin') {
  if (method === 'passkey') {
    await virtualPasskey(page);

    return passkeySignup(page);
  }

  return signup(page);
}

const lockedScreen = (page: Page) => page.getByRole('heading', { name: 'Welcome back', exact: true });

async function unlock(page: Page, method: 'passkey' | 'pin') {
  if (method === 'pin') {
    const locked = page.getByRole('region', { name: 'Welcome back' });

    await locked.getByLabel('Your PIN', { exact: true }).fill(pin);
  }

  await expect(page.getByRole('button', { name: 'Lock vault', exact: true })).toBeVisible();
}

async function trackPasskeyReturnAssertions(page: Page, method: 'passkey' | 'pin') {
  if (method === 'passkey') {
    await page.evaluate(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);

      navigator.credentials.get = (options) => {
        const root = document.documentElement;

        root.dataset['returnAssertions'] = String(Number(root.dataset['returnAssertions'] ?? 0) + 1);

        return get(options);
      };
    });
  }
}

async function expectPinLockedOnReturn(page: Page, method: 'passkey' | 'pin') {
  if (method !== 'pin') {
    return;
  }

  await expect(lockedScreen(page)).toBeVisible();

  await expect(page.getByRole('link', { name: 'Import transactions' })).toHaveCount(0);

  await expect(page.getByRole('region', { name: 'Movements' })).toHaveCount(0);
}

async function expectSinglePasskeyReturnAssertion(page: Page, method: 'passkey' | 'pin') {
  if (method === 'passkey') {
    await expect(page.locator('html')).toHaveAttribute('data-return-assertions', '1');
  }
}

async function expectVaultAfterReload(page: Page, method: 'passkey' | 'pin') {
  if (method === 'pin') {
    await expect(lockedScreen(page)).toBeVisible();
  } else {
    await expect(page.getByRole('button', { name: 'Lock vault', exact: true })).toBeVisible();
  }
}

test(
  'applies only the reviewed local batch and keeps returning vaults out of first use',
  { tag: '@personal-import' },
  async ({ page, browserName }, info) => {
    test.slow();
    const method = importUnlockMethod(browserName);

    await signUpForImport(page, method);

    await page.goto('/en/personal?setup=local');

    await expect(page).toHaveURL(
      (url) => url.pathname === '/en/welcome' && url.searchParams.get('returnTo') === '/personal?setup=local',
    );

    await expect(page.getByRole('link', { name: 'Import transactions' })).toHaveCount(0);

    await setupPersonalVault(page, method, pin);

    await expect(page.getByRole('heading', { name: 'Import in Nive' })).toBeVisible();

    const statement = await readFile(join(workspaceRoot, 'docs/fixtures/personal-import/statement.csv'), 'utf8');
    const file = info.outputPath('statement.csv');
    const oversized = info.outputPath('too-many-rows.csv');

    await mkdir(info.outputDir, { recursive: true });

    await writeFile(file, statement.replace('Synthetic notebooks,TEST-PAPER-10', 'Synthetic pens,'));

    await writeFile(oversized, `date,amount\n${'2026-10-28,-10.00\n'.repeat(2001)}`);

    const importer = page.locator('app-local-import');
    const input = importer.getByLabel('Local file', { exact: true });

    await expect(input).toHaveAccessibleDescription('Bank statement (CSV or XLSX) or invoice (XML)');

    await input.setInputFiles(oversized);

    await expect(importer.getByRole('alert')).toHaveText(
      'You can import up to 2,000 data rows at a time. Split the file and keep the column headers in each part.',
    );

    await input.setInputFiles(file);

    await importer.getByRole('button', { name: 'Review assigned rows' }).click();

    const review = importer.locator('app-import-review');

    await review.getByRole('button', { name: 'Reject plan' }).click();

    await input.setInputFiles(file);

    await importer.getByRole('button', { name: 'Review assigned rows' }).click();

    await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption('new');

    await review.getByRole('textbox', { name: 'Account name', exact: true }).fill('Synthetic local account');

    await review.getByRole('combobox', { name: 'Currency', exact: true }).first().selectOption('MXN');

    await review.getByRole('textbox', { name: 'Opening amount', exact: true }).fill('0');

    const categories = await review.getByRole('textbox', { name: 'Budget category' }).all();

    for (const category of categories) {
      await category.fill('Supplies');
    }

    await expect(review.getByRole('radio', { name: 'Add movement', checked: true })).toHaveCount(3);

    await review.getByRole('button', { name: 'Review exact values' }).click();

    await expect(page.getByRole('heading', { name: 'Import complete' })).toHaveCount(0);

    const [backup] = await completeVaultPull(page, () =>
      Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/sync/push')),
        review.getByRole('button', { name: 'Approve and save import' }).click(),
      ]),
    );

    expect(backup.ok()).toBe(true);

    const result = page.getByRole('region', { name: 'Import complete' });

    await expect(result.getByRole('heading')).toBeFocused();

    await expect(result.getByRole('link', { name: 'Accounts' })).toBeVisible();

    await expect(result.getByRole('link', { name: 'Budgets' })).toHaveCount(0);

    await result.getByRole('link', { name: 'Accounts' }).click();

    const accountsHeading = page.getByRole('heading', { name: 'Accounts and balances', exact: true });

    await expect(accountsHeading).toBeFocused();

    await expect(accountsHeading).toBeInViewport();

    await result.getByRole('link', { name: 'Movements' }).click();

    const movementHeading = page.getByRole('heading', { name: 'Movement history', exact: true });

    await expect(movementHeading).toBeFocused();

    await expect(movementHeading).toBeInViewport();

    await page.goBack();

    await expect(accountsHeading).toBeFocused();

    await expect(accountsHeading).toBeInViewport();

    const movements = page.getByRole('list', { name: 'Movement list' }).getByRole('listitem');

    await expect(movements).toHaveCount(3);

    await movements.filter({ hasText: 'Synthetic pens' }).getByRole('button', { name: 'Edit', exact: true }).click();

    const editor = page
      .locator('app-movement-editor')
      .filter({ has: page.getByRole('heading', { name: 'Edit movement' }) });

    await editor.getByLabel('Date', { exact: true }).fill('2026-10-06');

    await editor.getByLabel('Note', { exact: true }).fill('Edited synthetic pens');

    await editor.getByRole('button', { name: 'Save changes' }).click();

    await page
      .getByRole('dialog', { name: 'Confirm movement edit' })
      .getByRole('button', { name: 'Save changes' })
      .click();

    await expect(movements.filter({ hasText: 'Edited synthetic pens' })).toHaveCount(1);

    await openLocalImporter(importer);

    await input.setInputFiles(file);

    await importer.getByRole('button', { name: 'Review assigned rows' }).click();

    await expect(review.getByText('Already imported', { exact: true })).toHaveCount(3);

    await expect(review.getByRole('radio')).toHaveCount(0);

    await expect(review.getByRole('button', { name: 'Approve and save import' })).toBeDisabled();

    await expect(movements).toHaveCount(3);

    await review.getByRole('button', { name: 'Reject plan' }).click();

    const overlap = info.outputPath('overlap.csv');

    await writeFile(
      overlap,
      [
        'date,kind,amount,currency,note,reference,merchant;details',
        '2026-10-06,expense,20,MXN,Synthetic evidence,TEST-LINK,Synthetic merchant;paper',
        '2026-11-04,income,24.50,MXN,Refund of synthetic charge,TEST-PAPER-04,Synthetic merchant;refund',
        '2026-10-06,expense,20,MXN,Synthetic skipped row,,Synthetic merchant;skip',
        '2026-10-06,expense,20,MXN,Synthetic additional charge,,Synthetic merchant;post',
      ].join('\n'),
    );

    await input.setInputFiles(overlap);

    await expect(importer.getByRole('alert')).toHaveText('Choose the separator your CSV uses.');

    await importer.getByRole('combobox', { name: 'CSV separator' }).selectOption({ label: 'Comma' });

    await importer.getByRole('button', { name: 'Review assigned rows' }).click();

    await review
      .getByRole('combobox', { name: 'Account', exact: true })
      .selectOption({ label: 'Synthetic local account (MXN)' });

    const overlapCategories = await review.getByRole('textbox', { name: 'Budget category' }).all();

    for (const category of overlapCategories) {
      await category.fill('Supplies');
    }

    const linkRow = review.getByRole('group', { name: /CSV · Row 2/ });
    const refundRow = review.getByRole('group', { name: /CSV · Row 3/ });
    const skipRow = review.getByRole('group', { name: /CSV · Row 4/ });
    const postRow = review.getByRole('group', { name: /CSV · Row 5/ });

    await expect(linkRow.getByRole('radio', { checked: true })).toHaveCount(0);

    await expect(refundRow.getByRole('radio', { name: 'Add movement' })).toBeChecked();

    await expect(refundRow.getByRole('radio', { name: /Link to transaction/ })).toHaveCount(0);

    await expect(postRow.getByRole('radio', { checked: true })).toHaveCount(0);

    await linkRow.getByRole('radio', { name: /Link to transaction 1 · 2026-10-06 · Edited synthetic pens/ }).check();

    await skipRow.getByRole('radio', { name: 'Skip row' }).check();

    await postRow.getByRole('radio', { name: 'Add movement' }).check();

    await review.getByRole('button', { name: 'Review exact values' }).click();

    await review.getByRole('button', { name: 'Approve and save import' }).click();

    await expect(movements).toHaveCount(5);

    await expect(movements.filter({ hasText: 'Edited synthetic pens' })).toContainText('TEST-LINK');

    await expect(movements.filter({ hasText: 'Refund of synthetic charge' })).toContainText('Income');

    await expect(movements.filter({ hasText: 'Synthetic additional charge' })).toHaveCount(1);

    await expect(movements.filter({ hasText: 'Synthetic skipped row' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Lock vault' }).click();

    await expect(page.getByRole('heading', { name: 'Import in Nive', exact: true })).toHaveCount(0);

    await expect(lockedScreen(page)).toBeVisible();

    await page.reload();

    await unlock(page, method);

    await expect(movements).toHaveCount(5);

    await expect(page.getByRole('heading', { name: 'Import in Nive', exact: true })).toHaveCount(0);
  },
);

test(
  'checks the vault deadline on return from a hidden tab and keeps account expiry separate',
  { tag: '@personal-import' },
  async ({ page, browserName }) => {
    const method = importUnlockMethod(browserName);

    const email = await signUpForImport(page, method);

    await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

    const welcome = page.getByRole('heading', { name: 'What do you want to tackle first?', exact: true });
    const locked = lockedScreen(page);
    const open = page.getByRole('button', { name: 'Lock vault', exact: true });

    await expect(welcome).toBeVisible();

    await expect(page).toHaveURL('/en/welcome?returnTo=%2Fpersonal');

    await expect(page.getByRole('link', { name: 'Import transactions' })).toHaveCount(0);

    await expect(page.getByText('Vault privacy', { exact: true })).toHaveCount(0);

    await expect(page.getByRole('link', { name: 'Vault passkeys' })).toHaveCount(0);

    await expect(locked).toHaveCount(0);

    await page.clock.install();

    await setupPersonalVault(page, method, pin);

    await expect(open).toBeVisible();

    await expect(page.getByRole('link', { name: 'Import transactions', exact: true })).toBeVisible();

    await trackPasskeyReturnAssertions(page, method);

    // Measure from the hidden transition after setup, without running scheduled timeout callbacks.
    const hiddenAt = await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));

      return Date.now();
    });

    await page.clock.setSystemTime(hiddenAt + 4 * 60_000);

    await expect(open).toBeVisible();

    await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown')));

    await page.clock.setSystemTime(hiddenAt + 5 * 60_000);

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await expectPinLockedOnReturn(page, method);

    await expect(page).toHaveURL(/\/en\/personal$/);

    await unlock(page, method);

    await expect(open).toBeVisible();

    await expectSinglePasskeyReturnAssertion(page, method);

    await page.reload();

    await expectVaultAfterReload(page, method);

    await expireSession(email);

    await page.reload();

    await expect(page).toHaveURL(/\/auth\/sign-in\?returnTo=%2Fpersonal$/);
  },
);
