import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import type { Locator, Page, Request } from '@playwright/test';

import { openMoreOptions } from './support/more-options';
import {
  clickDuring,
  expect,
  expireSession,
  createAccountPasskey,
  signup,
  test,
  virtualPasskey,
  waitForRequestWindow,
} from './support/fixtures';
import { expectStackedActions } from './support/action-layout';
import { openLocalImporter, openStatementDetails } from './support/import';
import {
  completeVaultPull,
  holdVaultPull,
  lockPersonalVault,
  personalTopic,
  setupPersonalVault,
} from './support/ledger';

const pin = '048261';
const importUnlockMethod = (browser: string) => (browser === 'chromium' ? 'passkey' : 'pin');

async function signUpForImport(page: Page, method: 'passkey' | 'pin') {
  if (method === 'passkey') {
    await virtualPasskey(page);

    const email = await signup(page);

    await createAccountPasskey(page, email, '/welcome');

    return email;
  }

  return signup(page);
}

const lockedScreen = (page: Page) => page.getByRole('heading', { name: 'Welcome back', exact: true });

async function unlock(page: Page, method: 'passkey' | 'pin') {
  if (method === 'pin') {
    const locked = page.getByRole('region', { name: 'Welcome back' });

    await locked.getByLabel('Your PIN', { exact: true }).fill(pin);
  }

  await expect(page.locator('app-personal-finance').getByRole('heading', { level: 1 })).toBeVisible();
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
    await expect(page.locator('app-personal-finance').getByRole('heading', { level: 1 })).toBeVisible();
  }
}

test(
  'applies only the reviewed local batch and keeps returning vaults out of first use',
  { tag: '@personal-import' },
  async ({ page, browserName }, info) => {
    test.slow();
    const method = importUnlockMethod(browserName);

    await signUpForImport(page, method);

    await page.goto('/app/en/personal?setup=local');

    await expect(page).toHaveURL(
      (url) => url.pathname === '/app/en/welcome' && url.searchParams.get('returnTo') === '/personal?setup=local',
    );

    await expect(page.getByRole('link', { name: 'Import transactions' })).toHaveCount(0);

    await setupPersonalVault(page, method, pin);

    await expect(page.getByRole('heading', { name: 'Import in Nive' })).toBeVisible();

    await page.getByRole('link', { name: 'Import options', exact: true }).click();

    const importInNive = page.getByRole('link', { name: 'Import in Nive', exact: true });

    await expectStackedActions([importInNive, page.getByRole('link', { name: 'Link your AI assistant', exact: true })]);

    await expect(page.getByRole('link', { name: 'Add transactions without a file', exact: true })).toBeVisible();

    await page.goBack();

    await expect(page.getByRole('heading', { name: 'Import in Nive' })).toBeVisible();

    const statement = await readFile(join(workspaceRoot, 'docs/fixtures/personal-import/statement.csv'), 'utf8');
    const file = info.outputPath('statement.csv');
    const oversized = info.outputPath('too-many-rows.csv');

    await mkdir(info.outputDir, { recursive: true });

    await writeFile(file, statement.replace('Synthetic notebooks,TEST-PAPER-10', 'Synthetic pens,'));

    await writeFile(oversized, `date,amount\n${'2026-10-28,-10.00\n'.repeat(2001)}`);

    const importer = page.locator('app-local-import');
    const input = importer.getByLabel('Local file', { exact: true });

    await expect(input).toHaveAccessibleDescription(
      'Choose invoices (XML) together or one bank statement (CSV or XLSX).',
    );

    await input.setInputFiles(oversized);

    await expect(importer.getByRole('alert')).toHaveText(
      'You can import up to 2,000 data rows at a time. Split the file and keep the column headers in each part.',
    );

    await input.setInputFiles(file);

    await importer.getByRole('button', { name: 'Review assigned rows' }).click();

    const review = importer.locator('app-import-review');

    const reject = review.getByRole('button', { name: "Don't save anything" });

    await expectStackedActions([review.getByRole('button', { name: 'Review all' }), reject]);

    await reject.click();

    await input.setInputFiles(file);

    await importer.getByRole('button', { name: 'Review assigned rows' }).click();

    await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption('new');

    await review.getByRole('textbox', { name: 'Account name', exact: true }).fill('Synthetic local account');

    await review.getByRole('combobox', { name: 'Currency', exact: true }).first().selectOption('MXN');

    await review.getByRole('textbox', { name: 'Opening amount', exact: true }).fill('0');

    await openStatementDetails(review);

    const categories = await review.getByRole('textbox', { name: 'Budget category' }).all();

    for (const category of categories) {
      await category.fill('Supplies');
    }

    await expect(review.getByRole('radio', { name: 'Add movement', checked: true })).toHaveCount(3);

    await review.getByRole('button', { name: 'Review all' }).click();

    await expect(page.getByRole('heading', { name: 'Import complete' })).toHaveCount(0);

    const [backup] = await completeVaultPull(page, () =>
      Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/sync/push')),
        review.getByRole('button', { name: 'Save import' }).click(),
      ]),
    );

    expect(backup.ok()).toBe(true);

    const result = page.getByRole('region', { name: 'Import complete' });

    await expect(result.getByRole('heading')).toBeFocused();

    await expect(result.getByRole('link', { name: 'Accounts' })).toBeVisible();

    await expect(result.getByRole('link', { name: 'Budgets' })).toHaveCount(0);

    await result.getByRole('link', { name: 'Accounts' }).click();

    const accountsHeading = page.getByRole('heading', { name: 'Accounts', exact: true });

    await expect(accountsHeading).toBeFocused();

    await expect(accountsHeading).toBeInViewport();

    await personalTopic(page, 'movements');

    const movementHeading = page.getByRole('heading', { name: 'Movements', exact: true });

    await expect(movementHeading).toBeFocused();

    await expect(movementHeading).toBeInViewport();

    await personalTopic(page, 'accounts');

    await expect(accountsHeading).toBeFocused();

    await expect(accountsHeading).toBeInViewport();

    await personalTopic(page, 'movements');

    const movements = page.getByRole('list', { name: 'Movement list' }).locator('[data-movement-row]');

    await expect(movements).toHaveCount(3);

    await movements.filter({ hasText: 'Synthetic pens' }).getByRole('link').click();

    const source = page.locator('app-personal-movements').getByText(/^CSV ·/);
    const imported = page.getByText('Imported from a file', { exact: true });

    await expect(source).toBeHidden();

    await imported.click();

    await expect(source).toBeVisible();

    const movementOptions = await openMoreOptions(page);

    await movementOptions.getByRole('button', { name: 'Edit', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Edit movement', level: 1 })).toBeFocused();

    const editor = page.locator('app-movement-editor');

    await editor.getByLabel('Date', { exact: true }).fill('2026-10-06');

    await editor.getByLabel('Note', { exact: true }).fill('Edited synthetic pens');

    await editor.getByRole('button', { name: 'Save changes' }).click();

    await page
      .getByRole('dialog', { name: 'Confirm movement edit' })
      .getByRole('button', { name: 'Save changes' })
      .click();

    await personalTopic(page, 'movements');

    await expect(movements.filter({ hasText: 'Edited synthetic pens' })).toHaveCount(1);

    await openLocalImporter(page);

    await input.setInputFiles(file);

    await importer.getByRole('button', { name: 'Review assigned rows' }).click();

    await expect(review.getByText('Already imported', { exact: true })).toHaveCount(3);

    await expect(review.getByRole('radio')).toHaveCount(0);

    await review.getByRole('button', { name: 'Review all' }).click();

    await expect(review.getByRole('button', { name: 'Save import' })).toBeDisabled();

    await review.getByRole('button', { name: "Don't save anything" }).click();

    await personalTopic(page, 'movements');

    await expect(movements).toHaveCount(3);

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

    await openLocalImporter(page);

    await input.setInputFiles(overlap);

    await expect(importer.getByRole('alert')).toHaveText('Choose the separator your CSV uses.');

    await importer.getByRole('combobox', { name: 'CSV separator' }).selectOption({ label: 'Comma' });

    await importer.getByRole('button', { name: 'Review assigned rows' }).click();

    await review
      .getByRole('combobox', { name: 'Account', exact: true })
      .selectOption({ label: 'Synthetic local account (MXN)' });

    await openStatementDetails(review);

    const overlapCategories = await review.getByRole('textbox', { name: 'Budget category' }).all();

    for (const category of overlapCategories) {
      await category.fill('Supplies');
    }

    const linkRow = review.getByRole('group', { name: /CSV · Position 2/ });
    const refundRow = review.getByRole('group', { name: /CSV · Position 3/ });
    const skipRow = review.getByRole('group', { name: /CSV · Position 4/ });
    const postRow = review.getByRole('group', { name: /CSV · Position 5/ });

    await expect(linkRow.getByRole('radio', { checked: true })).toHaveCount(0);

    await expect(refundRow.getByRole('radio', { name: 'Add movement' })).toBeChecked();

    await expect(refundRow.getByRole('radio', { name: /Match to an existing transaction/ })).toHaveCount(0);

    await expect(postRow.getByRole('radio', { checked: true })).toHaveCount(0);

    await linkRow
      .getByRole('radio', { name: /Match to an existing transaction Oct 6, 2026 · Edited synthetic pens/ })
      .check();

    await skipRow.getByRole('radio', { name: 'Skip' }).check();

    await postRow.getByRole('radio', { name: 'Add movement' }).check();

    await review.getByRole('button', { name: 'Review all' }).click();

    const finalRows = review.locator('ul.workspace-list-card > li');
    const matched = finalRows.filter({ hasText: 'Synthetic evidence' });
    const disclosure = matched.locator('summary');

    await expect(matched).toContainText('Matched to Edited synthetic pens, Oct 6, 2026');

    await expect(finalRows.filter({ hasText: 'Refund of synthetic charge' })).toContainText('Income');

    await expect(finalRows.filter({ hasText: 'Synthetic skipped row' })).toContainText('Skipped');

    await expect(finalRows.filter({ hasText: 'Synthetic additional charge' })).toContainText('Expense');

    await expect(disclosure).toHaveAccessibleName('View details for Synthetic evidence, row 1');

    await expect(matched.getByText('TEST-LINK', { exact: true })).toHaveCount(0);

    await disclosure.press('Enter');

    await expect(matched.getByText('TEST-LINK', { exact: true })).toBeVisible();

    await expect(matched.getByText('Statement date', { exact: true })).toBeVisible();

    await disclosure.press('Space');

    await expect(matched.getByText('TEST-LINK', { exact: true })).toHaveCount(0);

    await waitForRequestWindow();

    const viewport = page.viewportSize()!;
    const pane = page.locator('main[data-slot="page-scroll"]');
    const pull = await holdVaultPull(page);

    try {
      await page.setViewportSize({ ...viewport, height: 680 });

      await review.getByRole('button', { name: 'Save import' }).click();

      await pull.requested;

      // Verify that completing the write and leaving review resets the scroll position.
      await pane.evaluate((main) => (main.scrollTop = 32));

      await expect.poll(() => pane.evaluate((main) => main.scrollTop)).toBeGreaterThan(24);

      await review.getByRole('link', { name: 'Import', exact: true }).click();

      await clickDuring(page.getByRole('link', { name: 'Back to Movements', exact: true }), async () => {
        pull.release();

        await expect(page.getByText('Saved to your data.', { exact: true }).first()).toBeVisible();

        await expect.poll(() => pane.evaluate((main) => main.scrollTop)).toBe(0);
      });

      await expect(page).toHaveURL('/app/en/personal/movements');

      await expect(page.getByRole('link', { name: 'Back to Personal', exact: true })).toBeVisible();
    } finally {
      pull.release();

      await page.setViewportSize(viewport);
    }

    await expect(movements).toHaveCount(5);

    await movements.filter({ hasText: 'Edited synthetic pens' }).getByRole('link').click();

    await page.getByText('Imported from a file', { exact: true }).click();

    await expect(page.locator('app-personal-movements')).toContainText('TEST-LINK');

    await personalTopic(page, 'movements');

    await movements.filter({ hasText: 'Refund of synthetic charge' }).getByRole('link').click();

    const refund = page.getByRole('region', { name: 'Refund of synthetic charge', exact: true });

    await expect(refund).toContainText('Income');

    await personalTopic(page, 'movements');

    await expect(movements.filter({ hasText: 'Synthetic additional charge' })).toHaveCount(1);

    await expect(movements.filter({ hasText: 'Synthetic skipped row' })).toHaveCount(0);

    await lockPersonalVault(page, { stayInSecurity: method === 'passkey' });

    await expect(page.getByRole('heading', { name: 'Import in Nive', exact: true })).toHaveCount(0);

    await expect(lockedScreen(page)).toBeVisible();

    await page.goto('/app/en/personal/movements');

    await unlock(page, method);

    await personalTopic(page, 'movements');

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

    await page.goto('/app/en/personal');

    const welcome = page.getByRole('heading', { name: 'What do you want to tackle first?', exact: true });
    const locked = lockedScreen(page);
    const open = page.locator('app-personal-index h1');

    await expect(welcome).toBeVisible();

    await expect(page).toHaveURL('/app/en/welcome?returnTo=%2Fpersonal');

    await expect(page.getByRole('link', { name: 'Import transactions' })).toHaveCount(0);

    await expect(page.getByText('Vault privacy', { exact: true })).toHaveCount(0);

    await expect(page.getByRole('link', { name: 'Passkey' })).toHaveCount(0);

    await expect(locked).toHaveCount(0);

    await page.clock.install();

    await setupPersonalVault(page, method, pin);

    await expect(open).toBeVisible();

    await expect(page.getByRole('link', { name: 'Add movement', exact: true })).toBeVisible();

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

    await expect(page).toHaveURL(/\/passkey\/sign-in\?returnTo=%2Fpersonal$/);
  },
);

async function chooseNewInvoiceAccount(step: Locator, currency: string) {
  await step.getByRole('combobox', { name: 'Account', exact: true }).selectOption('new');

  await step.getByRole('textbox', { name: 'Account name', exact: true }).fill(`Fern ${currency}`);

  await expect(step.getByRole('combobox', { name: 'Currency', exact: true })).toHaveValue(currency);

  await step.getByRole('textbox', { name: 'Opening amount', exact: true }).fill('0');
}

async function choosePendingMxnAccount(step: Locator) {
  await step.getByRole('combobox', { name: 'Account', exact: true }).selectOption({ label: 'Fern MXN (MXN, new)' });
}

function recordImportPushes(page: Page, writes: Request[]) {
  const onRequest = (request: Request) => {
    if (request.url().endsWith('/sync/push')) {
      writes.push(request);
    }
  };

  page.on('request', onRequest);

  return () => page.off('request', onRequest);
}

test(
  'reviews three XML invoices in picker order and saves them in one import',
  { tag: '@personal-import' },
  async ({ page }, info) => {
    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await openLocalImporter(page);

    await expect(page.getByRole('heading', { name: 'Import files', exact: true })).toBeVisible();

    const invoices = [
      {
        name: 'z-notebook.xml',
        description: 'Paper Fern notebook',
        currency: 'MXN',
        chooseAccount: chooseNewInvoiceAccount,
        nextButton: 'Next invoice',
      },
      {
        name: 'a-pen.xml',
        description: 'Paper Fern pen',
        currency: 'USD',
        chooseAccount: chooseNewInvoiceAccount,
        nextButton: 'Next invoice',
      },
      {
        name: 'm-pencils.xml',
        description: 'Paper Fern pencils',
        currency: 'MXN',
        chooseAccount: choosePendingMxnAccount,
        nextButton: 'Review all',
      },
    ].map(({ name, description, currency, chooseAccount, nextButton }, index) => ({
      path: info.outputPath(name),
      name,
      description,
      currency,
      chooseAccount,
      nextButton,
      xml: `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0"
      TipoDeComprobante="I" MetodoPago="PUE" Moneda="${currency}" Total="25.00" Fecha="2026-12-14T12:00:00">
      <c:Emisor Rfc="ZZZ010101Z90"/><c:Receptor Rfc="QQQ010101Q90"/>
      <c:Conceptos><c:Concepto Descripcion="${description}" Cantidad="1" Importe="25.00"/></c:Conceptos>
      <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital"
        UUID="10000000-0000-4000-8000-00000000000${index + 1}"/></c:Complemento>
    </c:Comprobante>`,
    }));

    await mkdir(info.outputDir, { recursive: true });

    await Promise.all(invoices.map(({ path, xml }) => writeFile(path, xml)));

    const importer = page.locator('app-local-import');
    const review = importer.locator('app-import-review');

    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      importer.getByLabel('Local file', { exact: true }).click(),
    ]);

    expect(chooser.isMultiple()).toBe(true);

    await chooser.setFiles(invoices.map(({ path }) => path));

    await expect(importer.getByLabel('Your RFC', { exact: true })).toBeVisible();

    await importer.getByLabel('Your RFC', { exact: true }).fill('QQQ010101Q90');

    await completeVaultPull(page, () => importer.getByRole('button', { name: 'Save RFC', exact: true }).click());

    await expect(review.getByText('Invoice 1 of 3', { exact: true })).toBeVisible();

    const writes: Request[] = [];
    const stopRecording = recordImportPushes(page, writes);

    try {
      for (const [index, invoice] of invoices.entries()) {
        const step = review.locator('app-import-account:visible');

        await expect(review.getByText(`Invoice ${index + 1} of 3`, { exact: true })).toBeVisible();

        await expect(step.getByText(invoice.description, { exact: true })).toBeVisible();

        const details = step.getByText('View details and folio', { exact: true });

        await details.click();

        await expect(step.getByText(invoice.name, { exact: true })).toBeVisible();

        await details.click();

        await invoice.chooseAccount(step, invoice.currency);

        await step.getByRole('radio', { name: /^Add as a new expense/ }).check();

        await review.getByRole('button', { name: invoice.nextButton, exact: true }).click();
      }

      await expect(review.getByRole('heading', { name: 'Review before saving' })).toBeVisible();

      await expect(review.getByText(/^New expense/)).toHaveCount(3);

      const accountHeadings = review.getByRole('heading', { name: /^Fern / });

      await expect(accountHeadings).toHaveText([/^\s*Fern MXN · MXN\b/, /^\s*Fern USD · USD\b/]);

      const mxnRows = accountHeadings.first().locator('..').locator(':scope > ul > li');
      const usdRows = accountHeadings.last().locator('..').locator(':scope > ul > li');

      await expect(mxnRows).toHaveText([/Paper Fern notebook/, /Paper Fern pencils/]);

      await expect(usdRows).toHaveText([/Paper Fern pen/]);

      await expect(review.getByRole('button', { name: 'Change', exact: true })).toHaveCount(3);

      await expect(review.getByText('View details', { exact: true })).toHaveCount(3);

      const pencils = mxnRows.last();

      await pencils.getByText('View details', { exact: true }).click();

      await expect(pencils.getByText('m-pencils.xml', { exact: true })).toBeVisible();

      await pencils.getByRole('button', { name: 'Change', exact: true }).click();

      await expect(review.getByText('Invoice 3 of 3', { exact: true })).toBeVisible();

      await review.getByRole('button', { name: 'Review all', exact: true }).click();

      expect(writes).toHaveLength(0);

      await completeVaultPull(page, () => review.getByRole('button', { name: 'Save import', exact: true }).click());

      await expect(page.getByRole('link', { name: 'View movements', exact: true })).toBeVisible();

      expect(writes).toHaveLength(1);
    } finally {
      stopRecording();
    }

    await page.getByRole('link', { name: 'View movements', exact: true }).click();

    const movements = page.getByRole('list', { name: 'Movement list' }).locator('[data-movement-row]');

    await expect(movements).toHaveCount(3);

    for (const invoice of invoices) {
      const movement = movements.filter({ has: page.getByText(invoice.description, { exact: true }) });

      await expect(movement).toHaveCount(1);

      await expect(movement).toContainText(`Fern ${invoice.currency}`);
    }
  },
);
