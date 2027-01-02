import { join } from 'node:path';

import {
  budgetPeriodContaining,
  changePlanSchema,
  localCalendarDate,
  nextBudgetPeriod,
  type ImportRow,
} from '@nive/finance';
import { z } from 'zod';

import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { openLocalImporter, openStatementDetails, writeRuntimeCsv } from './support/import';
import {
  completeVaultPull,
  personalTopic,
  publishLedgerAccount,
  setLedgerDay,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';
import { approveRuntimeAccount, type RuntimeFixture, joinRuntimeVault } from './support/runtime';

const pin = '048261';

test(
  'imports both statement sides as one debt payment and replays them across browser and runtime',
  {
    tag: ['@personal-import', '@runtime'],
  },
  async ({ page, baseURL, runtime }) => {
    test.slow();
    const local = await runtime(baseURL!);
    let mcp: Awaited<ReturnType<RuntimeFixture['connectMcp']>> | undefined;

    try {
      await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      const email = await signup(page);

      await page.goto('/app/en/personal');

      const checking = 'Synthetic funding';
      const card = 'Synthetic card';

      await setupPersonalVault(page, 'pin', pin);

      await publishLedgerAccount(page, checking);

      await expect(page).toHaveURL(/\/en\/personal\/accounts$/);

      const personalUrl = page.url();
      const approval = await page.context().newPage();

      try {
        await approveRuntimeAccount(approval, local, email);
      } finally {
        await approval.close();
      }

      await joinRuntimeVault(page, local, '759206', pin);

      const prompts: string[] = [];
      const connected = await local.connectMcp((message) => {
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

        await openStatementDetails(review);

        await review.getByRole('combobox', { name: 'Movement type', exact: true }).selectOption('transfer');

        await review.getByRole('combobox', { name: 'Debit or credit', exact: true }).selectOption(side);

        await review
          .getByRole('combobox', { name: 'Other account', exact: true })
          .selectOption({ label: `${other} (MXN)` });
      };
      const reviewedPayment = async (note: string) => {
        await review.getByRole('button', { name: 'Review all' }).click();

        const payment = review.getByRole('listitem').filter({ has: page.getByText(note, { exact: true }) });

        await expect(payment).toContainText(`${checking} → ${card}`);

        return payment;
      };

      const save = async () => {
        await waitForRequestWindow();

        await completeVaultPull(page, () => review.getByRole('button', { name: 'Save import' }).click());

        await expect(vaultSync(page)).toHaveText('Your data is synced');
      };

      await openLocalImporter(page);

      const disclosure = importer.locator('details').filter({ hasText: 'File help' });

      await disclosure.locator(':scope > summary').press('Enter');

      await expect(disclosure).toHaveJSProperty('open', true);

      await expect(importer.getByLabel('Local file', { exact: true })).toHaveAccessibleDescription(
        'Choose invoices (XML) together or one bank statement (CSV or XLSX).',
      );

      await upload(debitFile);

      await selectTransfer(checking, 'debit', card);

      await expect(review.getByRole('radio', { name: 'Add movement' })).toBeChecked();

      await reviewedPayment(debit.note);

      await save();

      await upload(creditFile);

      await selectTransfer(card, 'credit', checking);

      const link = review.getByRole('radio', {
        name: /Match to an existing transaction.*Synthetic payment debit.*Synthetic funding → Synthetic card/,
      });

      await expect(link).toBeVisible();

      await expect(review.getByRole('radio', { checked: true })).toHaveCount(0);

      await link.check();

      const matched = await reviewedPayment(credit.note);

      await expect(matched).toContainText('Matched to Synthetic payment debit,');

      await save();

      for (const path of [debitFile, creditFile]) {
        await upload(path);

        await expect(review.getByText(/Already imported/)).toBeVisible();

        await expect(review.getByRole('radio')).toHaveCount(0);

        await review.getByRole('button', { name: 'Review all' }).click();

        await expect(review.getByRole('listitem')).toContainText('Already imported');

        await expect(review.getByRole('button', { name: 'Save import' })).toBeDisabled();

        await review.getByRole('button', { name: "Don't save anything" }).click();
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

      await personalTopic(page, 'budget');

      const budgets = page.locator('app-personal-budgets');

      await budgets.getByRole('link', { name: 'Payments and savings' }).click();

      const payment = budgets
        .getByRole('listitem')
        .filter({ has: page.getByRole('heading', { name: `Debt payment for ${card}` }) });

      await expect(payment.locator('dd')).toHaveText(['$15', '$7.25', '$7.75']);

      await personalTopic(page, 'movements');

      const movementList = page.getByRole('list', { name: 'Movement list' });

      await expect(movementList.locator('[data-movement-row]')).toHaveCount(1);

      const historyPath = join(local.directory, 'history.csv');
      const oldestDate = '2000-01-01';
      const rows = Array.from({ length: 3_001 }, (_, index) => ({
        ...debit,
        amountMinor: '123',
        source: { ...debit.source, row: index + 2, reference: `HISTORY-${index}` },
        note: `Synthetic history ${index}`,
      }));

      rows[0].date = oldestDate;
      rows[3_000].date = `${month}-04`;

      const { requestId } = await writeRuntimeCsv(historyPath, fundingId, rows);
      const historyImport = {
        requestId,
        account: { id: fundingId },
        files: [
          {
            path: historyPath,
            mapping: { date: 0, dateFormat: 'yyyy-mm-dd', kind: 1, amount: 2, currency: 3, note: 4, reference: 5 },
          },
        ],
      };

      await waitForRequestWindow(28);

      await expect(connected.call('nive_import_file', historyImport)).resolves.toMatchObject({
        structuredContent: { status: 'applied', completedParts: 2 },
      });

      await expect(
        connected.call('nive_import_file', { ...historyImport, requestId: crypto.randomUUID() }),
      ).resolves.toMatchObject({
        structuredContent: { status: 'already_applied', alreadyImportedRows: rows.length },
      });

      // The fixed ledger day survives navigation. Signed vault requests need the current time.
      await page.clock.setSystemTime(new Date());

      await page.reload();

      await completeVaultPull(page, () => pinField.fill(pin));

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      await expect(movementList.getByText('Synthetic history 3000', { exact: true })).toBeVisible();

      const more = page.getByRole('button', { name: 'Show more transactions' });
      const visibleCount = await movementList.locator('[data-movement-row]').count();
      const firstNewRow = movementList.getByRole('link').nth(visibleCount);

      await more.focus();

      await more.press('Enter');

      await expect(firstNewRow).toBeFocused();

      const position = await firstNewRow.evaluate((row) => {
        row.scrollIntoView({ block: 'center', behavior: 'instant' });

        return row.getBoundingClientRect().top;
      });

      await firstNewRow.click();

      await page.getByRole('link', { name: 'Back to Movements', exact: true }).click();

      await expect(firstNewRow).toBeFocused();

      const restored = await firstNewRow.evaluate((row) => row.getBoundingClientRect().top);

      expect(Math.abs(restored - position)).toBeLessThanOrEqual(2);

      // Every imported expense has the same amount, so the balance counts all 3,001 expenses and the one transfer.
      await personalTopic(page, 'accounts');

      const accountsPage = page.locator('app-personal-accounts').getByRole('region', { name: 'Accounts', exact: true });
      const funding = accountsPage.getByRole('link', { name: /Synthetic funding/ });

      await expect(funding).toContainText('No balance yet');

      const breakdown = accountsPage
        .locator('details')
        .filter({ has: page.getByText('Balance breakdown', { exact: true }) });

      await breakdown.locator('summary').click();

      const balance = breakdown.getByRole('listitem').filter({
        has: page.getByRole('heading', { name: 'Synthetic funding', exact: true }),
      });

      await expect(balance.locator('dd').nth(2)).toHaveText('-$3,698.48');

      await personalTopic(page, 'movements');

      await page.getByRole('button', { name: 'Filter', exact: true }).click();

      await page.getByLabel('Month', { exact: true }).selectOption(oldestDate.slice(0, 7));

      await expect(movementList.locator('[data-movement-row]')).toHaveCount(1);

      await expect(movementList.getByText('Synthetic history 0', { exact: true })).toBeVisible();
    } finally {
      await mcp?.close();
    }
  },
);
