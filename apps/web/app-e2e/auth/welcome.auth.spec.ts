import { readMailCode } from '@visomi-stack/dev-testing';

import {
  address,
  completeAuthRequest,
  continueAfterSignup,
  expect,
  password,
  register,
  saveRecoveryWords,
  surfacePath,
  test,
  createAccountPasskey,
  signup,
  virtualPasskey,
} from './support/fixtures';
import { personalTopic, createLedgerAccount, setupPersonalVault, vaultSync } from './support/ledger';
import {
  button,
  completeGuidedPinSetup,
  finishWithoutHousehold,
  heading,
  householdQuestion,
  pin,
  radio,
  reloadGuidedVault,
  resumeLegacyWelcome,
  startHandoff,
} from './support/welcome';
import { expectStackedActions } from './support/action-layout';
import { enterWelcomeDebtCard } from './support/welcome-debt';

const monthlyPlans = [
  {
    locale: 'en',
    goal: 'What do you want to tackle first?',
    spending: 'Make it to payday',
    debt: 'Get out of debt',
    saving: 'Save for something',
    spendingHint: 'See what’s left to spend',
    method: 'How do you want to start?',
    period: 'How often do you get paid?',
    periodOption: 'Every month',
    scheduleLabel: 'How often',
    web: 'I’ll build it myself',
    shape: 'How much do you want to spend each month?',
    secure: 'Create your vault',
    usePin: 'Use a PIN',
    advance: 'Continue',
    back: 'Back',
    account: 'Main account',
    category: 'My spending',
    pin: 'Your PIN',
    confirmPin: 'Repeat your PIN',
    setPin: 'Create PIN',
    locked: 'Unlock your vault',
    unlock: 'Unlock with PIN',
    household: householdQuestion,
    acknowledge: 'Confirm vault backup',
    wordsSaved: 'I saved all 12 words',
    achievement: 'Your budget is ready',
    finish: 'Go to Home',
    home: 'Home',
    balance: 'Left to spend $12,000',
    editBudget: 'Edit budget',
    create: 'Create an account',
    codeLabel: 'Verification code',
  },
  {
    locale: 'es',
    goal: '¿Qué quieres resolver primero?',
    spending: 'Llegar al siguiente pago',
    debt: 'Salir de deudas',
    saving: 'Ahorrar para algo',
    spendingHint: 'Ve cuánto te queda para gastar',
    method: '¿Cómo quieres empezar?',
    period: '¿Cada cuándo recibes tu dinero?',
    periodOption: 'Cada mes',
    scheduleLabel: 'Cada cuándo',
    web: 'Yo lo armo',
    shape: '¿Cuánto quieres gastar al mes?',
    secure: 'Crea tu bóveda',
    usePin: 'Usar un PIN',
    advance: 'Continuar',
    back: 'Atrás',
    account: 'Cuenta principal',
    category: 'Mis gastos',
    pin: 'Tu PIN',
    confirmPin: 'Repite tu PIN',
    setPin: 'Crear PIN',
    locked: 'Desbloquea tu bóveda',
    unlock: 'Desbloquear con PIN',
    household: '¿Organizas gastos con tu familia?',
    acknowledge: 'Confirma el respaldo',
    wordsSaved: 'Ya guardé las 12 palabras',
    achievement: 'Tu presupuesto está listo',
    finish: 'Ir a Inicio',
    home: 'Inicio',
    balance: 'Te quedan $12,000',
    editBudget: 'Editar presupuesto',
    create: 'Crear una cuenta',
    codeLabel: 'Código de verificación',
  },
];

const plans = [
  ...monthlyPlans.map((copy) => ({ ...copy, cadence: 'monthly' })),
  {
    ...monthlyPlans[1],
    cadence: 'biweekly',
    periodOption: 'Cada quincena',
    shape: '¿Cuánto quieres gastar por quincena?',
  },
];

for (const copy of plans) {
  test(
    `continues through a ${copy.cadence} MXN 12,000 budget in ${copy.locale} and resumes across reloads`,
    { tag: '@welcome' },
    async ({ page }) => {
      test.slow();
      const email = address();

      await page.setViewportSize({ width: 375, height: 844 });

      await page.emulateMedia({ reducedMotion: 'reduce' });

      await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      await page.goto(surfacePath('auth', `/${copy.locale}/auth/sign-up/password`));

      await page.locator('input[type="email"]').fill(email);

      await page.locator('#account-password').fill(password);

      await completeAuthRequest(page, 'password/sign-up', () => button(page, copy.create).click());

      const code = page.getByLabel(copy.codeLabel, { exact: true });

      await expect(code).toBeVisible();

      await expect(heading(page, copy.goal)).toHaveCount(0);

      const verifyCode = await readMailCode(email);

      await completeAuthRequest(page, 'email/verify', () => code.fill(verifyCode));

      await expect(page).toHaveURL(`/app/${copy.locale}/welcome`);

      await resumeLegacyWelcome(page);

      await expect(heading(page, copy.goal)).toBeFocused();

      const overflows = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);

      expect(overflows).toBe(false);

      await expect(page.getByRole('group', { name: copy.goal })).toBeVisible();

      await expect(radio(page, copy.spending)).toBeChecked();

      await expect(radio(page, copy.spending)).toHaveAccessibleDescription(copy.spendingHint);

      await expect(radio(page, copy.debt)).toBeVisible();

      await expect(radio(page, copy.saving)).toBeVisible();

      await expect(page.getByRole('group', { name: copy.goal }).getByRole('radio')).toHaveCount(3);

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

      await expect(heading(page, copy.period)).toBeFocused();

      await expectStackedActions([button(page, copy.advance)], { quiet: [button(page, copy.back)] });

      await radio(page, copy.periodOption).check();

      await button(page, copy.advance).click();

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

      await expect(button(page, copy.usePin)).toBeVisible();

      await button(page, copy.back).press('Enter');

      await expect(heading(page, copy.shape)).toBeFocused();

      await page.reload();

      await expect(heading(page, copy.shape)).toBeFocused();

      await expect(radio(page, '$12,000 MXN')).toBeChecked();

      await button(page, copy.advance).click();

      await button(page, copy.usePin).click();

      await page.getByLabel(copy.pin, { exact: true }).fill(pin);

      await page.getByLabel(copy.confirmPin, { exact: true }).fill(pin);

      await button(page, copy.setPin).click();

      await expect(page.locator('[data-vault-recovery-words] li')).toHaveCount(12, { timeout: 20_000 });

      await expect(button(page, copy.acknowledge)).toBeDisabled();

      await page.getByRole('checkbox', { name: copy.wordsSaved, exact: true }).check();

      await button(page, copy.acknowledge).click();

      await expect(heading(page, copy.household)).toBeVisible();

      await reloadGuidedVault(page, copy);

      await expect(heading(page, copy.household)).toBeVisible();

      await finishWithoutHousehold(page, copy.locale);

      await expect(heading(page, copy.achievement)).toBeFocused();

      await expect(page.getByText(new RegExp(copy.category))).toBeVisible();

      await page.reload();

      await expect(heading(page, copy.locked)).toBeVisible();

      await page.getByLabel(copy.pin, { exact: true }).fill(pin);

      await button(page, copy.unlock).click({ timeout: 20_000 });

      await expect(heading(page, copy.achievement)).toBeVisible({ timeout: 20_000 });

      await button(page, copy.finish).click();

      await expect(page).toHaveURL(`/app/${copy.locale}/home`);

      await expect(heading(page, copy.home)).toBeFocused();

      await expect(page.getByText(copy.balance, { exact: true })).toBeVisible();

      await page.getByRole('navigation').getByRole('link', { name: 'Personal', exact: true }).click();

      await personalTopic(page, 'budget');

      const budgets = page.locator('app-personal-budgets');

      await expect(budgets.getByRole('heading', { level: 1 })).toBeFocused();

      await expect(budgets.getByLabel(copy.scheduleLabel, { exact: true })).toHaveValue(copy.cadence);

      const budget = budgets.getByRole('link', { name: new RegExp(copy.category) });

      await expect(budget).toContainText('$12,000');

      await budget.click();

      await expect(heading(page, copy.category)).toBeFocused();

      await expect(budgets.locator('dd')).toHaveText(['$12,000', '$0']);

      await budgets.getByRole('button', { name: copy.editBudget, exact: true }).click();

      await expect(budgets.getByRole('heading', { name: copy.editBudget, exact: true })).toBeVisible();

      await personalTopic(page, 'accounts');

      const account = page
        .locator('#personal-accounts')
        .locator('..')
        .getByRole('listitem')
        .filter({
          has: page.getByText(copy.account, { exact: true }),
        });

      await expect(account).toHaveCount(1);

      await personalTopic(page, 'budget');

      await expect(
        page
          .locator('app-personal-budgets')
          .getByRole('listitem')
          .filter({
            has: page.getByRole('link', { name: new RegExp(copy.category) }),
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

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.reload();

    await expect(heading(page, 'Welcome back')).toBeVisible();

    await page.goto('/app/en/welcome');

    await expect(heading(page, 'Unlock your vault')).toBeFocused();

    await expect(page.getByLabel('Repeat your PIN', { exact: true })).toHaveCount(0);

    await expect(radio(page, 'Make it to payday')).toHaveCount(0);

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await button(page, 'Unlock with PIN').click();

    await expect(page).toHaveURL('/app/en/home');

    await expect(page.getByRole('link', { name: 'Continue setup' })).toHaveCount(0);
  },
);

test('skips Secure for a synchronized and open empty vault', { tag: '@welcome' }, async ({ page }) => {
  test.slow();

  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await register(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await page.getByRole('link', { name: 'Home', exact: true }).first().click();

  await expect(heading(page, 'Your plan')).toBeFocused();

  await button(page, 'See my plan').click();

  await expect(heading(page, 'Home')).toBeVisible();

  await expect(heading(page, 'Create your vault')).toHaveCount(0);

  await expect(page.getByText('Left to spend $6,000', { exact: true })).toBeVisible();
});

test(
  'creates one savings goal with the default amount after a Secure reload',
  { tag: '@welcome' },
  async ({ page }) => {
    test.slow();

    await startHandoff(page);

    await radio(page, 'Save for something').check();

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    const amount = heading(page, 'How much will you save?');
    const date = heading(page, 'When do you want to reach your goal?');
    const target = page.getByRole('textbox', { name: 'Savings target (MXN)', exact: true });

    await expect(amount).toBeFocused();

    await expect(target).toHaveValue('6000.00');

    await target.fill('6789.50');

    await button(page, 'Continue').click();

    await expect(date).toBeFocused();

    await expect(radio(page, '6 months')).toBeChecked();

    await button(page, 'Continue').click();

    await expect(heading(page, 'Create your vault')).toBeVisible();

    await page.reload();

    await expect(amount).toBeFocused();

    await expect(target).toHaveValue('6000.00');

    await button(page, 'Continue').click();

    await expect(date).toBeFocused();

    await expect(radio(page, '6 months')).toBeChecked();

    await button(page, 'Continue').click();

    await completeGuidedPinSetup(page);

    await finishWithoutHousehold(page);

    const achievement = heading(page, 'Your savings goal is ready');

    await expect(achievement).toBeFocused();

    await page.reload();

    await expect(heading(page, 'Unlock your vault')).toBeVisible();

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await button(page, 'Unlock with PIN').click();

    await expect(achievement).toBeVisible();

    await button(page, 'Go to Home').click();

    await expect(page).toHaveURL('/app/en/home');

    await page.getByRole('navigation').getByRole('link', { name: 'Personal', exact: true }).click();

    await personalTopic(page, 'goals');

    const goalRow = page.locator('app-personal-goals').getByRole('link', { name: /^My savings goal/ });

    await expect(goalRow).toHaveCount(1);

    await expect(goalRow).toContainText('$0');

    const href = await goalRow.getAttribute('href');
    const hash = new URL(href!, page.url()).hash;

    await page.goto(`/app/en/personal/goals/detail${hash}`);

    await page.reload();

    await expect(heading(page, 'Welcome back')).toBeVisible();

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(page).toHaveURL(`/app/en/personal/goals/detail${hash}`);

    await expect(heading(page, 'My savings goal')).toBeFocused();

    await expect(page.locator('app-personal-goals')).toContainText('Target $6,000');

    await personalTopic(page, 'accounts');

    const savingsAccounts = page.locator('app-personal-accounts').getByRole('link', { name: /^Savings\b/ });

    await expect(savingsAccounts).toHaveCount(1);
  },
);

test(
  'resumes debt review, saves a single card and opens its payment plan editor',
  { tag: '@welcome' },
  async ({ page }) => {
    test.slow();

    await startHandoff(page);

    await radio(page, 'Get out of debt').check();

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    const balance = page.getByLabel('Outstanding balance (MXN)', { exact: true });

    await radio(page, 'Credit card').check();

    await button(page, 'Continue').click();

    await expect(heading(page, 'Enter your debt details')).toBeFocused();

    await enterWelcomeDebtCard(page);

    await button(page, 'Continue').click();

    await expect(heading(page, 'Create your vault')).toBeVisible();

    await page.reload();

    await expect(heading(page, 'Enter your debt details')).toBeFocused();

    await expect(balance).toHaveValue('');

    await enterWelcomeDebtCard(page);

    await button(page, 'Continue').click();

    await completeGuidedPinSetup(page);

    await finishWithoutHousehold(page);

    await expect(heading(page, 'You saved your debt')).toBeFocused();

    await reloadGuidedVault(page);

    await expect(heading(page, 'You saved your debt')).toBeFocused();

    await button(page, 'Build your payment plan').click();

    await expect(page).toHaveURL(/\/personal\/debts\/detail#debt-plan-[a-f0-9-]{36}$/);

    await expect(heading(page, 'Payment plan for Credit card')).toBeFocused();

    await expect(page.getByRole('textbox', { name: 'Monthly payment cap', exact: true })).toHaveValue('');

    const debt = page.getByRole('region', { name: 'Credit card', exact: true });

    await expect(debt.getByText('Amount owed', { exact: true })).toBeVisible();

    await expect(debt.getByText('$1,450.50', { exact: true })).toHaveCount(1);

    await page.locator('app-sidebar').getByRole('link', { name: 'Home', exact: true }).click();

    await page.getByRole('navigation').getByRole('link', { name: 'Personal', exact: true }).click();

    await personalTopic(page, 'debts');

    const card = page.locator('app-personal-accounts').getByRole('link', { name: /^Credit card/ });

    await expect(card).toHaveCount(1);

    await expect(card).toContainText('You owe $1,450.50');

    await expect(card.getByRole('progressbar')).toHaveCount(0);

    await card.click();

    await debt.getByRole('link', { name: 'Build your payment plan', exact: true }).click();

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

test(
  'creates a vault in Welcome with the passkey registered for the account',
  { tag: '@welcome' },
  async ({ page, browserName }) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Only the Chromium authenticator exposes PRF.
    test.skip(browserName !== 'chromium', 'Requires a virtual authenticator with PRF');
    const { credentialIds } = await virtualPasskey(page);

    const email = await signup(page);

    await createAccountPasskey(page, email, '/welcome');

    await continueAfterSignup(page);

    await resumeLegacyWelcome(page);

    const keys = await credentialIds('www.nive.localhost');

    expect(keys).toHaveLength(1);

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    await button(page, 'Continue').click();

    await expect(heading(page, 'Create your vault')).toBeFocused();

    await expect(page.getByText('Step 5 of 7', { exact: true })).toBeVisible();

    await expect(button(page, 'Use a PIN')).toBeVisible();

    await button(page, 'Use fingerprint or face').click();

    await saveRecoveryWords(page);

    await finishWithoutHousehold(page);

    await expect(heading(page, 'Your budget is ready')).toBeFocused();

    const retained = await credentialIds('www.nive.localhost');

    expect(retained).toEqual(keys);
  },
);

test('waits for workspace discovery before showing resumed debt details', { tag: '@welcome' }, async ({ page }) => {
  await startHandoff(page);

  await radio(page, 'Get out of debt').check();

  for (let step = 0; step < 3; step++) {
    await button(page, 'Continue').click();
  }

  await radio(page, 'Credit card').check();

  await button(page, 'Continue').click();

  await expect(heading(page, 'Enter your debt details')).toBeVisible();

  const workspaces = /\/api\/vault\/workspaces(?:\?|$)/;

  await page.route(workspaces, (route) => route.fulfill({ status: 503 }));

  await page.reload();

  const retry = button(page, 'Try again');

  await expectStackedActions([retry], { quiet: [page.getByRole('link', { name: 'Go to Home', exact: true })] });

  await page.unroute(workspaces);

  await retry.click();

  await expect(heading(page, 'Enter your debt details')).toBeVisible();

  let release!: () => void;
  const discovery = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route('**/api/vault/workspaces?*', async (route) => {
    await discovery;

    await route.continue();
  });

  try {
    await Promise.all([
      page.waitForRequest((request) => new URL(request.url()).pathname === '/api/vault/workspaces'),
      page.reload({ waitUntil: 'commit' }),
    ]);

    await expect(heading(page, 'Let’s make your first plan')).toBeVisible();

    await expect(button(page, 'Continue')).toHaveCount(0);
  } finally {
    release();
  }

  await expect(heading(page, 'Enter your debt details')).toBeFocused();

  await enterWelcomeDebtCard(page);

  await button(page, 'Continue').click();

  await expect(heading(page, 'Create your vault')).toBeFocused();
});

test('keeps Continue focused while a welcome vault refresh is pending', { tag: '@welcome' }, async ({ page }) => {
  test.slow();

  await startHandoff(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await page.getByRole('link', { name: 'Home', exact: true }).first().click();

  await page.getByRole('link', { name: 'Continue setup', exact: true }).click();

  await expect(heading(page, 'What do you want to tackle first?')).toBeFocused();

  await radio(page, 'Get out of debt').check();

  for (let step = 0; step < 3; step++) {
    await button(page, 'Continue').click();
  }

  await radio(page, 'Credit card').check();

  await button(page, 'Continue').click();

  await enterWelcomeDebtCard(page);

  const next = button(page, 'Continue');

  await next.focus();

  let release!: () => void;
  const refresh = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route('**/sync/pull', async (route) => {
    await refresh;

    await route.continue();
  });

  try {
    await Promise.all([
      page.waitForRequest((request) => request.url().endsWith('/sync/pull')),
      page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow'))),
    ]);

    await expect(button(page, 'Back')).toBeDisabled();

    await expect(next).toBeFocused();

    await next.press('Enter');

    await expect(heading(page, 'Enter your debt details')).toBeVisible();

    await expect(next).toBeDisabled();

    await page.getByLabel('Statement cut day of month', { exact: true }).press('Enter');

    await expect(heading(page, 'Enter your debt details')).toBeVisible();
  } finally {
    release();
  }

  await next.click();

  await expect(heading(page, householdQuestion)).toBeFocused();

  const checkpointKeys = () =>
    page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('nive:g1:nive:welcome:')));

  await expect.poll(checkpointKeys).toHaveLength(1);

  await reloadGuidedVault(page);

  await expect(heading(page, householdQuestion)).toBeVisible();

  await page.goto('/app/en/home');

  await page.getByLabel('Your PIN', { exact: true }).fill(pin);

  await expect(heading(page, 'Home')).toBeVisible();

  await expect.poll(checkpointKeys).toEqual([]);

  await expect(page.getByRole('link', { name: 'Continue setup', exact: true })).toHaveCount(0);
});
