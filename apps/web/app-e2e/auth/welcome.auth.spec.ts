import { mkdir, writeFile } from 'node:fs/promises';

import { readMailCode } from '@visomi-stack/dev-testing';
import type { Page, TestInfo } from '@playwright/test';

import { address, completeAuthRequest, expect, password, register, saveRecoveryKey, test } from './support/fixtures';
import { openLocalImporter } from './support/import';
import { createLedgerAccount, setLedgerDay, setupPersonalVault, vaultSync } from './support/ledger';
import { enterWelcomeDebtCard } from './support/welcome-debt';

const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const radio = (page: Page, name: string) => page.getByRole('radio', { name, exact: true });
const pin = '048261';

const locales = [
  {
    locale: 'en',
    goal: 'What do you want to achieve?',
    spending: 'Control spending',
    debt: 'Pay off debt',
    saving: 'Save money',
    spendingHint: 'Make a monthly budget',
    method: 'How do you want to start?',
    web: 'On the web',
    shape: 'What’s your budget?',
    secure: 'How do you want to protect your information?',
    advance: 'Continue',
    back: 'Back',
    account: 'Main account',
    category: 'Monthly spending',
    pin: 'Local unlock PIN',
    confirmPin: 'Confirm your new PIN',
    setPin: 'Set up with PIN',
    locked: 'Unlock your vault',
    unlock: 'Unlock with PIN',
    recovery: 'Download recovery key (.txt)',
    acknowledge: 'I saved my recovery key',
    achievement: 'Your budget is ready!',
    finish: 'Go to Home',
    home: 'Home',
    progress: '$0.00 of $12,000.00 MXN spent this month',
    editBudget: 'Edit budget',
    create: 'Create an account',
    codeLabel: 'Verification code',
  },
  {
    locale: 'es',
    goal: '¿Qué quieres lograr?',
    spending: 'Controlar gastos',
    debt: 'Pagar deudas',
    saving: 'Ahorrar',
    spendingHint: 'Arma tu presupuesto mensual',
    method: '¿Cómo quieres empezar?',
    web: 'En la web',
    shape: '¿Cuál es tu presupuesto?',
    secure: '¿Cómo proteges tu información?',
    advance: 'Continuar',
    back: 'Atrás',
    account: 'Cuenta principal',
    category: 'Gastos del mes',
    pin: 'PIN de desbloqueo local',
    confirmPin: 'Confirma tu nuevo PIN',
    setPin: 'Configurar con PIN',
    locked: 'Desbloquea tu bóveda',
    unlock: 'Desbloquear con el PIN',
    recovery: 'Descargar clave de recuperación (.txt)',
    acknowledge: 'Ya guardé mi clave de recuperación',
    achievement: '¡Tu presupuesto está listo!',
    finish: 'Ir a Inicio',
    home: 'Inicio',
    progress: '$0.00 de $12,000.00 MXN gastados este mes',
    editBudget: 'Editar presupuesto',
    create: 'Crear una cuenta',
    codeLabel: 'Código de verificación',
  },
];

for (const copy of locales) {
  test(
    `continues through the default MXN 12,000 budget in ${copy.locale} and resumes across reloads`,
    { tag: '@welcome' },
    async ({ page }) => {
      test.slow();
      const email = address();

      await page.setViewportSize({ width: 375, height: 844 });

      await page.emulateMedia({ reducedMotion: 'reduce' });

      await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      await page.goto(`/app/${copy.locale}/auth/sign-up/password`);

      await page.locator('input[type="email"]').fill(email);

      await page.locator('#account-password').fill(password);

      await completeAuthRequest(page, 'password/sign-up', () => button(page, copy.create).click());

      const code = page.getByLabel(copy.codeLabel, { exact: true });

      await expect(code).toBeVisible();

      await expect(heading(page, copy.goal)).toHaveCount(0);

      const verifyCode = await readMailCode(email);

      await completeAuthRequest(page, 'email/verify', () => code.fill(verifyCode));

      await expect(page).toHaveURL(`/app/${copy.locale}/welcome`);

      await expect(heading(page, copy.goal)).toBeFocused();

      const overflows = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);

      expect(overflows).toBe(false);

      await expect(page.getByRole('group', { name: copy.goal })).toBeVisible();

      await expect(radio(page, copy.spending)).toBeChecked();

      await expect(radio(page, copy.spending)).toHaveAccessibleDescription(copy.spendingHint);

      await expect(radio(page, copy.debt)).toBeVisible();

      await expect(radio(page, copy.saving)).toBeVisible();

      const illustrations = page.locator('app-welcome svg[aria-hidden="true"]');

      await expect(illustrations).toHaveCount(3);

      await expect(illustrations.locator('.ill').first()).toHaveCSS('animation-name', 'none');

      await page.keyboard.press('Tab');

      await expect(radio(page, copy.spending)).toBeFocused();

      await page.keyboard.press('ArrowRight');

      await expect(radio(page, copy.debt)).toBeChecked();

      await page.keyboard.press('ArrowLeft');

      await expect(radio(page, copy.spending)).toBeChecked();

      await page.keyboard.press('Tab');

      await expect(button(page, copy.advance)).toBeFocused();

      await page.keyboard.press('Enter');

      await expect(heading(page, copy.method)).toBeFocused();

      await expect(radio(page, copy.web)).toBeChecked();

      await button(page, copy.advance).click();

      await expect(heading(page, copy.shape)).toBeFocused();

      await page.reload();

      await expect(heading(page, copy.shape)).toBeFocused();

      await expect(radio(page, '$12,000 MXN')).toBeChecked();

      await expect(page.getByText(new RegExp(copy.account))).toBeVisible();

      await button(page, copy.advance).click();

      await expect(heading(page, copy.secure)).toBeVisible();

      await expect(page.getByLabel(copy.pin, { exact: true })).toBeVisible();

      await button(page, copy.back).press('Enter');

      await expect(heading(page, copy.shape)).toBeFocused();

      await page.reload();

      await expect(heading(page, copy.shape)).toBeFocused();

      await expect(radio(page, '$12,000 MXN')).toBeChecked();

      await button(page, copy.advance).click();

      await page.getByLabel(copy.pin, { exact: true }).fill(pin);

      await page.getByLabel(copy.confirmPin, { exact: true }).fill(pin);

      await button(page, copy.setPin).click();

      const recovery = page.getByRole('link', { name: copy.recovery, exact: true });

      await recovery.waitFor();

      await expect(button(page, copy.acknowledge)).toBeDisabled();

      const [recoveryFile] = await Promise.all([page.waitForEvent('download'), recovery.click()]);

      await recoveryFile.delete();

      await button(page, copy.acknowledge).click();

      await expect(heading(page, copy.achievement)).toBeFocused();

      await expect(page.getByText(new RegExp(copy.category))).toBeVisible();

      await page.reload();

      await expect(heading(page, copy.locked)).toBeVisible();

      await page.getByLabel(copy.pin, { exact: true }).fill(pin);

      await button(page, copy.unlock).click();

      await expect(heading(page, copy.achievement)).toBeVisible();

      await button(page, copy.finish).click();

      await expect(page).toHaveURL(`/app/${copy.locale}/home`);

      await expect(heading(page, copy.home)).toBeFocused();

      const card = page.getByRole('article').filter({ has: heading(page, copy.category) });

      await expect(card).toHaveCount(1);

      const progress = card.getByRole('progressbar', { name: copy.progress, exact: true });

      await expect(progress).toHaveAttribute('value', '0');

      await expect(progress).toHaveAttribute('max', '1200000');

      await card.getByRole('link', { name: copy.editBudget, exact: true }).click();

      await expect(page).toHaveURL(`/app/${copy.locale}/personal#personal-budgets`);

      await expect(page.locator('#personal-budgets')).toBeFocused();

      const account = page
        .locator('#personal-accounts')
        .locator('..')
        .getByRole('listitem')
        .filter({
          has: page.getByText(copy.account, { exact: true }),
        });

      await expect(account).toHaveCount(1);

      await expect(
        page
          .locator('app-personal-budgets')
          .getByRole('listitem')
          .filter({
            has: heading(page, copy.category),
          }),
      ).toHaveCount(1);
    },
  );
}

test(
  'unlocks an existing vault before checking eligibility and bypasses a ledger with data',
  { tag: '@welcome' },
  async ({ page }) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await register(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await createLedgerAccount(page, 'Synthetic existing account');

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await page.reload();

    await expect(button(page, 'Unlock with PIN')).toBeVisible();

    await page.goto('/app/en/welcome');

    await expect(heading(page, 'Unlock your vault')).toBeFocused();

    await expect(page.getByLabel('Confirm your new PIN', { exact: true })).toHaveCount(0);

    await expect(radio(page, 'Control spending')).toHaveCount(0);

    await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

    await button(page, 'Unlock with PIN').click();

    await expect(page).toHaveURL('/app/en/home');

    await expect(page.getByRole('link', { name: 'Continue your setup' })).toHaveCount(0);
  },
);

test('skips Secure for a synchronized and open empty vault', { tag: '@welcome' }, async ({ page }) => {
  test.slow();

  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await register(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await page.getByRole('link', { name: 'Home', exact: true }).first().click();

  await expect(heading(page, 'What do you want to achieve?')).toBeFocused();

  await button(page, 'Continue').click();

  await button(page, 'Continue').click();

  await button(page, 'Continue').click();

  await expect(heading(page, 'Your budget is ready!')).toBeVisible();

  await expect(heading(page, 'How do you want to protect your information?')).toHaveCount(0);
});

async function completeGuidedPinSetup(page: Page): Promise<void> {
  await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

  await page.getByLabel('Confirm your new PIN', { exact: true }).fill(pin);

  await button(page, 'Set up with PIN').click();

  const recoveryFile = await saveRecoveryKey(page);

  await recoveryFile.delete();
}

async function startHandoff(page: Page): Promise<void> {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await register(page);
}

test(
  'creates one savings goal with the default amount after a Secure reload',
  { tag: '@welcome' },
  async ({ page }) => {
    test.slow();

    await startHandoff(page);

    await radio(page, 'Save money').check();

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    const shape = heading(page, 'When do you want to reach your goal?');
    const target = page.getByRole('textbox', { name: 'Savings target (MXN)', exact: true });

    await expect(shape).toBeFocused();

    await expect(radio(page, '6 months')).toBeChecked();

    await expect(target).toHaveValue('6000.00');

    await target.fill('6789.50');

    await button(page, 'Continue').click();

    await expect(page.getByLabel('Confirm your new PIN', { exact: true })).toBeVisible();

    await page.reload();

    await expect(shape).toBeFocused();

    await expect(radio(page, '6 months')).toBeChecked();

    await expect(target).toHaveValue('6000.00');

    await button(page, 'Continue').click();

    await completeGuidedPinSetup(page);

    const achievement = heading(page, 'Your savings goal is ready!');

    await expect(achievement).toBeFocused();

    await page.reload();

    await expect(heading(page, 'Unlock your vault')).toBeVisible();

    await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

    await button(page, 'Unlock with PIN').click();

    await expect(achievement).toBeVisible();

    await button(page, 'Go to Home').click();

    await expect(page).toHaveURL('/app/en/home');

    const goal = heading(page, 'My savings goal');
    const card = page.getByRole('article').filter({ has: goal });

    await expect(card).toHaveCount(1);

    await expect(card.getByRole('progressbar', { name: '$0.00 of $6,000.00 MXN saved', exact: true })).toHaveAttribute(
      'max',
      '600000',
    );

    await card.getByRole('link', { name: 'View savings goal', exact: true }).click();

    await expect(goal).toBeFocused();

    await expect(goal).toHaveCount(1);

    const savingsAccounts = page.locator('app-personal-accounts li').filter({
      has: page.getByText('Savings', { exact: true }),
    });

    await expect(savingsAccounts).toHaveCount(1);
  },
);

test(
  'resumes debt review, saves a single card and opens its payment plan editor',
  { tag: '@welcome' },
  async ({ page }) => {
    test.slow();

    await startHandoff(page);

    await radio(page, 'Pay off debt').check();

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    const balance = page.getByLabel('Outstanding balance (MXN)', { exact: true });

    await radio(page, 'Credit card').check();

    await enterWelcomeDebtCard(page);

    await button(page, 'Continue').click();

    await expect(page.getByLabel('Confirm your new PIN', { exact: true })).toBeVisible();

    await page.reload();

    await expect(radio(page, 'Credit card')).toBeChecked();

    await expect(balance).toHaveValue('');

    await enterWelcomeDebtCard(page);

    await button(page, 'Continue').click();

    await completeGuidedPinSetup(page);

    await expect(heading(page, 'Your debt is saved!')).toBeFocused();

    await reloadGuidedVault(page);

    await expect(heading(page, 'Your debt is saved!')).toBeFocused();

    await button(page, 'Build your payment plan').click();

    await expect(page).toHaveURL(/\/personal#debt-plan-[a-f0-9-]{36}$/);

    await expect(heading(page, 'Payment plan for Credit card')).toBeFocused();

    await expect(page.getByRole('textbox', { name: 'Monthly payment cap', exact: true })).toHaveValue('');

    await expect(page.getByText('· Amount owed MXN 1,450.50', { exact: true })).toHaveCount(1);

    await page.locator('app-sidebar').getByRole('link', { name: 'Home', exact: true }).click();

    const card = page.getByRole('article').filter({ has: heading(page, 'Credit card') });

    await expect(card).toHaveCount(1);

    await expect(card.getByText('$1,450.50 MXN outstanding', { exact: true })).toBeVisible();

    await expect(card.getByRole('progressbar')).toHaveCount(0);

    await card.getByRole('link', { name: 'Build your payment plan', exact: true }).click();

    await expect(heading(page, 'Payment plan for Credit card')).toBeFocused();

    await page.getByRole('textbox', { name: 'Monthly payment cap', exact: true }).fill('200');

    await button(page, 'Review payment plan').click();

    await expect(page.getByText(/Credit card · First payment/)).toBeVisible();

    await button(page, 'Approve plan').click();

    await page
      .getByRole('dialog', { name: 'Approve this payment plan?' })
      .getByRole('button', { name: 'Approve plan' })
      .click();

    await expect(page.getByText('Payment plan approved.', { exact: true })).toBeVisible();
  },
);

async function startGuidedImport(page: Page, goal = 'Control spending'): Promise<void> {
  await startHandoff(page);

  await setLedgerDay(page, '2026-12-14');

  await radio(page, goal).check();

  await button(page, 'Continue').click();

  await radio(page, 'Import a file').check();

  await button(page, 'Continue').click();

  await button(page, 'Continue').click();

  await completeGuidedPinSetup(page);

  await expect(page).toHaveURL('/app/en/welcome');

  await expect(heading(page, 'Import movements')).toBeFocused();
}

async function writeImportFixture(info: TestInfo, name: string, contents: string): Promise<string> {
  const file = info.outputPath(name);

  await mkdir(info.outputDir, { recursive: true });

  await writeFile(file, contents);

  return file;
}

function welcomeRequestIds(page: Page): Promise<{ saveId: string; importId: string }> {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.startsWith('nive:welcome:'))!;
    const { saveId, importId } = JSON.parse(localStorage.getItem(key)!);

    return { saveId, importId };
  });
}

async function reloadGuidedVault(page: Page): Promise<void> {
  await page.reload();

  await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

  await button(page, 'Unlock with PIN').click();
}

test(
  'maps, reviews and saves CSV movements in Welcome and prevents replay',
  { tag: '@welcome' },
  async ({ page }, info) => {
    test.slow();

    await startGuidedImport(page);

    const requestIds = await welcomeRequestIds(page);

    expect(requestIds.importId).toMatch(/^[\da-f-]{36}$/);
    expect(requestIds.importId).not.toBe(requestIds.saveId);

    const importer = page.locator('app-local-import');
    const review = page.locator('app-import-review');
    const file = await writeImportFixture(
      info,
      'sample.csv',
      'memo,value,day,type,code,ref\nSynthetic notebook,24.50,2026-12-14,expense,MXN,ONE\nSynthetic pen,2,2026-12-14,expense,MXN,TWO',
    );
    const loadCsv = async () => {
      await importer.getByLabel('Local file', { exact: true }).setInputFiles(file);

      for (const [name, value] of Object.entries({
        Note: '0',
        Amount: '1',
        Date: '2',
        'Movement type': '3',
        Currency: '4',
        Reference: '5',
      })) {
        await importer.getByRole('combobox', { name, exact: true }).selectOption(value);
      }

      await button(page, 'Review mapped rows').click();
    };
    const approve = button(page, 'Approve and save batch');
    const writes: string[] = [];

    page.on('request', (request) => {
      if (request.url().endsWith('/sync/push')) {
        writes.push(request.method());
      }
    });

    await loadCsv();

    await expect(approve).toBeDisabled();

    await expect(review.getByRole('option', { name: 'Main account (MXN)', exact: true })).toHaveCount(1);

    await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption({ label: 'Main account (MXN)' });

    const categories = await review.getByRole('textbox', { name: 'Budget category' }).all();

    for (const category of categories) {
      await category.fill('Monthly spending');
    }

    await button(page, 'Review exact values').click();

    await expect(review.getByText(/24\.50.*Synthetic notebook/)).toBeVisible();

    await expect(review.getByText(/2\.00.*Synthetic pen/)).toBeVisible();

    expect(writes).toHaveLength(0);

    await approve.click();

    await expect(heading(page, 'Your budget is ready!')).toBeFocused();

    await expect(page.getByText('2 movements imported', { exact: true })).toBeVisible();

    await reloadGuidedVault(page);

    await expect(heading(page, 'Your budget is ready!')).toBeFocused();

    await expect(page.getByText('2 movements imported', { exact: true })).toHaveCount(1);

    await expect(importer).toHaveCount(0);

    const restoredIds = await welcomeRequestIds(page);

    expect(restoredIds).toEqual(requestIds);

    await button(page, 'Go to Home').click();

    await expect(page.getByRole('progressbar', { name: '$26.50 of $12,000.00 MXN spent this month' })).toBeVisible();

    await page.getByRole('link', { name: 'Edit budget', exact: true }).click();

    const movements = page.getByRole('list', { name: 'Movement list' });

    await expect(movements.getByRole('listitem')).toHaveCount(2);

    await expect(movements.getByText('Synthetic notebook', { exact: true })).toBeVisible();

    await expect(movements.getByText('Synthetic pen', { exact: true })).toBeVisible();

    await openLocalImporter(importer);

    await loadCsv();

    await expect(review.getByText('Already imported', { exact: true })).toHaveCount(2);

    await expect(approve).toBeDisabled();

    await expect(movements.getByRole('listitem')).toHaveCount(2);

    await expect(
      page.locator('app-personal-budgets li').filter({ has: heading(page, 'Monthly spending') }),
    ).toHaveCount(1);

    await expect(
      page.locator('app-personal-accounts li').filter({ has: page.getByText('Main account', { exact: true }) }),
    ).toHaveCount(1);
  },
);

test(
  'requires CFDI settlement confirmation before importing into a savings account',
  { tag: '@welcome' },
  async ({ page }, info) => {
    test.slow();

    await startGuidedImport(page, 'Save money');

    const requestIds = await welcomeRequestIds(page);
    const abandoned = await writeImportFixture(
      info,
      'abandoned.csv',
      'date,kind,amount,currency,note\n2026-12-14,income,50,MXN,Unapproved synthetic row',
    );

    await page.getByLabel('Local file', { exact: true }).setInputFiles(abandoned);

    await button(page, 'Review mapped rows').click();

    await expect(heading(page, 'Review import and budget plan')).toBeVisible();

    await reloadGuidedVault(page);

    await expect(heading(page, 'Import movements')).toBeFocused();

    const restoredIds = await welcomeRequestIds(page);

    expect(restoredIds).toEqual(requestIds);

    const file = await writeImportFixture(
      info,
      'invoice.xml',
      `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" Total="250.00" Moneda="MXN" Fecha="2026-12-14T12:00:00">
      <c:Conceptos><c:Concepto Descripcion="Synthetic settled invoice"/></c:Conceptos>
      <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital" UUID="bf56ccf0-e809-4df2-b237-6817ac1aee02"/></c:Complemento>
    </c:Comprobante>`,
    );

    await page.getByLabel('Local file', { exact: true }).setInputFiles(file);

    const review = page.locator('app-import-review');
    const approve = button(page, 'Approve and save batch');

    await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption({ label: 'Savings (MXN)' });

    await review.getByRole('combobox', { name: 'Movement type', exact: true }).selectOption('income');

    await review.getByRole('checkbox', { name: 'I checked the source values for this row.' }).check();

    const settlement = radio(page, 'Confirm settlement and add movement');

    await expect(settlement).not.toBeChecked();

    await expect(approve).toBeDisabled();

    await settlement.check();

    await button(page, 'Review exact values').click();

    await expect(review.getByText(/Confirm settlement and add movement.*Synthetic settled invoice/)).toBeVisible();

    await approve.click();

    await expect(heading(page, 'Your savings goal is ready!')).toBeFocused();

    await expect(page.getByText('1 movement imported', { exact: true })).toBeVisible();

    await button(page, 'Go to Home').click();

    await expect(page.getByRole('progressbar', { name: '$0.00 of $6,000.00 MXN saved' })).toBeVisible();

    await expect(heading(page, 'My savings goal')).toHaveCount(1);

    await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

    const movements = page.getByRole('list', { name: 'Movement list' });

    await expect(movements.getByRole('listitem').filter({ hasText: 'Synthetic settled invoice' })).toHaveCount(1);

    await expect(movements.getByRole('listitem')).toHaveCount(1);
  },
);

test('asks for the file again on reload and can skip the import', { tag: '@welcome' }, async ({ page }, info) => {
  test.slow();

  await startGuidedImport(page);

  const input = page.getByLabel('Local file', { exact: true });

  const file = await writeImportFixture(
    info,
    'sample.csv',
    'date,kind,amount,currency,note\n2026-12-14,expense,50,MXN,Synthetic unapproved expense',
  );

  await input.setInputFiles(file);

  await button(page, 'Review mapped rows').click();

  await expect(heading(page, 'Review import and budget plan')).toBeVisible();

  await reloadGuidedVault(page);

  await expect(heading(page, 'Import movements')).toBeFocused();

  await expect(input).toBeVisible();

  await expect(input).toHaveValue('');

  await expect(heading(page, 'Review import and budget plan')).toHaveCount(0);

  await button(page, 'Do it later').click();

  await expect(heading(page, 'Your budget is ready!')).toBeFocused();

  await expect(page.getByText(/movements? imported/)).toHaveCount(0);

  await button(page, 'Go to Home').click();

  await expect(page.getByRole('progressbar', { name: '$0.00 of $12,000.00 MXN spent this month' })).toBeVisible();
});
