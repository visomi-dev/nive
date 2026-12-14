import { readMailCode } from '@visomi-stack/dev-testing';
import type { Page } from '@playwright/test';

import { address, completeAuthRequest, expect, password, register, saveRecoveryKey, test } from './support/fixtures';
import { createLedgerAccount, setupPersonalVault, vaultSync } from './support/ledger';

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
    secure: 'Protect your information',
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
    secure: 'Protege tu información',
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

      await expect(illustrations.locator('.scene').first()).toHaveCSS('animation-name', 'none');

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

      await expect(button(page, copy.acknowledge)).toBeDisabled();

      const download = page.waitForEvent('download');

      await page.getByRole('link', { name: copy.recovery, exact: true }).click();

      const recoveryFile = await download;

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

    await expect(page.getByRole('link', { name: 'Start guided setup' })).toHaveCount(0);
  },
);

test('skips Secure for a synchronized and open empty vault', { tag: '@welcome' }, async ({ page }) => {
  test.slow();

  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await register(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await page.getByRole('link', { name: 'Home', exact: true }).first().click();

  await page.getByRole('link', { name: 'Start guided setup', exact: true }).click();

  await button(page, 'Continue').click();

  await button(page, 'Continue').click();

  await button(page, 'Continue').click();

  await expect(heading(page, 'Your budget is ready!')).toBeVisible();

  await expect(heading(page, 'Protect your information')).toHaveCount(0);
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

test('hands off debt to the accounts editor without creating a plan', { tag: '@welcome' }, async ({ page }) => {
  test.slow();

  await startHandoff(page);

  await radio(page, 'Pay off debt').check();

  await button(page, 'Continue').click();

  await button(page, 'Continue').click();

  await button(page, 'Continue').click();

  await completeGuidedPinSetup(page);

  await expect(page).toHaveURL('/app/en/personal#personal-accounts');

  await expect(page.getByRole('textbox', { name: 'Account name', exact: true })).toBeVisible();

  await expect(page.getByText('Add an account to get started.', { exact: true })).toBeVisible();
});

test('hands off import to the existing local file entry', { tag: '@welcome' }, async ({ page }) => {
  test.slow();

  await startHandoff(page);

  await button(page, 'Continue').click();

  await radio(page, 'Import a file').check();

  await button(page, 'Continue').click();

  await button(page, 'Continue').click();

  await completeGuidedPinSetup(page);

  await expect(page).toHaveURL('/app/en/personal?setup=local&entry=welcome');

  await expect(heading(page, 'Import in Nive')).toBeVisible();

  await expect(page.locator('app-local-import input[type=file]')).toBeVisible();
});
