import { join } from 'node:path';

import type { Page } from '@playwright/test';

import { authClientHeaders, expect, expectNoVaultFrame, test, waitForRequestWindow } from './support/fixtures';
import { expectStackedActions } from './support/action-layout';
import { personalTopic, vaultSync } from './support/ledger';
import { openMoreOptions } from './support/more-options';
import { saveShortExpense, saveShortPlan, shortSignup, useDeferredRecoveryFixture } from './support/short-signup';
import { button, heading, pin } from './support/welcome';

async function setLedgerDay(page: Page, date: string) {
  await page.evaluate((localDate) => {
    const dateTime = new Date(`${localDate}T12:00:00`).getTime();

    // Change the calendar day while leaving the vault's Date.now() deadlines on wall time.
    window.Date = new Proxy(window.Date, {
      construct(target, args, newTarget) {
        return Reflect.construct(target, args.length ? args : [dateTime], newTarget);
      },
    });

    window.dispatchEvent(new Event('focus'));
  }, date);
}

const viewport = { width: 390, height: 844 };
const layouts = [
  { width: 390, height: 844, colorScheme: 'light' },
  { width: 390, height: 844, colorScheme: 'dark' },
  { width: 320, height: 740, colorScheme: 'light' },
  { width: 1280, height: 900, colorScheme: 'light' },
] as const;

test.use({ viewport, reducedMotion: 'reduce', timezoneId: 'America/Mexico_City', actionTimeout: 20_000 });

async function evidence(page: Page, state: string, audit = false) {
  const folder = process.env['HOME_SCREENSHOTS_DIR'];
  const axe = process.env['HOME_AXE_SCRIPT'];

  if (page.context().browser()?.browserType().name() !== 'chromium' || (!folder && !(audit && axe))) {
    return;
  }

  for (const { width, height, colorScheme } of layouts) {
    await page.setViewportSize({ width, height });

    await page.emulateMedia({ colorScheme });

    await page.evaluate(() => document.fonts.ready);

    if (folder) {
      await expect(page.locator('[data-vault-recovery-words]')).toHaveCount(0);

      await page.screenshot({ path: join(folder, `${state}-${width}-${colorScheme}.png`), animations: 'disabled' });
    }

    if (audit && axe && width === 390) {
      const violations = await page.evaluate(async () => {
        const browser = window as unknown as {
          axe: { run: () => Promise<{ violations: { id: string; nodes: { target: string[] }[] }[] }> };
        };

        const result = await browser.axe.run();

        return result.violations.map(({ id, nodes }) => ({
          id,
          nodes: nodes.map((node) => node.target),
        }));
      });

      expect(violations, `${state} in ${colorScheme}`).toEqual([]);
    }
  }

  await page.setViewportSize(viewport);

  await page.emulateMedia({ colorScheme: 'light' });
}

const homeLabels = {
  en: {
    assistant: 'Connect your AI assistant',
    duration: 'for 7 days',
    empty: 'No expenses yet.',
    context: 'Main account · Today',
    locked: 'Welcome back',
    resume: 'Continue setup',
    dismiss: 'Not now',
    recent: 'Recent expenses',
    all: 'See all',
    budgetAccount: 'Budget account',
    budgetCategory: 'Budget category',
    planned: 'Planned amount',
    schedule: 'How often',
    account: 'Main account (MXN)',
    saveBudget: 'Save budget',
    createBudget: 'Create budget',
    budgetSaved: 'Budget saved.',
    frequency: 'Change frequency',
    budgetCount: 'Across 3 budgets',
    overspent: 'You went over by $320',
    lastDay: 'for today',
    setPlan: 'Make your next budget',
    retry: 'Try loading again',
    synced: 'Your data is synced',
    syncing: 'Syncing your data…',
    balance: 'Left to spend',
    mainCategory: 'My spending',
    savedWords: 'I saved all 12 words',
    confirm: 'Confirm vault backup',
    invalid: 'Enter a valid amount greater than zero.',
  },
  es: {
    assistant: 'Conecta tu asistente de IA',
    duration: 'para 7 días',
    empty: 'Todavía no hay gastos.',
    context: 'Cuenta principal · Hoy',
    locked: 'Hola de nuevo',
    resume: 'Continuar configuración',
    dismiss: 'Ahora no',
    recent: 'Últimos gastos',
    all: 'Ver todos',
    budgetAccount: 'Cuenta del presupuesto',
    budgetCategory: 'Categoría de presupuesto',
    planned: 'Monto planeado',
    schedule: 'Cada cuándo',
    account: 'Cuenta principal (MXN)',
    saveBudget: 'Guardar presupuesto',
    createBudget: 'Crear presupuesto',
    budgetSaved: 'Se guardó el presupuesto.',
    frequency: 'Cambiar frecuencia',
    budgetCount: 'En 3 presupuestos',
    overspent: 'Te pasaste por $320',
    lastDay: 'para hoy',
    setPlan: 'Haz tu próximo presupuesto',
    retry: 'Volver a cargar',
    synced: 'Tus datos están sincronizados',
    syncing: 'Sincronizando tus datos…',
    balance: 'Te quedan',
    mainCategory: 'Mis gastos',
    savedWords: 'Ya guardé las 12 palabras',
    confirm: 'Confirma el respaldo',
    invalid: /monto.*mayor que cero/i,
  },
} as const;

async function prepareEvidence(page: Page, locale: keyof typeof homeLabels) {
  const axe = process.env['HOME_AXE_SCRIPT'];

  if (locale !== 'es' || page.context().browser()?.browserType().name() !== 'chromium') {
    return () => Promise.resolve();
  }

  if (axe) {
    await page.context().addInitScript({ path: axe });
  }

  return (state: string, audit = false) => evidence(page, state, audit);
}

for (const locale of ['en', 'es'] as const) {
  test(
    `shows the budget, expense entry, and attention in ${locale}`,
    { tag: ['@welcome', '@personal'] },
    async ({ page }) => {
      test.slow();

      const capture = await prepareEvidence(page, locale);

      await useDeferredRecoveryFixture(page);

      const journey = await shortSignup(page, 'pin', locale, false);
      const { copy } = journey;
      const labels = homeLabels[locale];
      const title = heading(page, copy.home);
      const amount = page.getByLabel(copy.amount, { exact: true });
      const note = page.locator('#quick-note');
      const add = button(page, copy.add);
      const save = button(page, copy.save);
      const recovery = button(page, copy.viewWords);
      const assistant = heading(page, labels.assistant);
      const balance = (value: string) => page.getByText(`${labels.balance} ${value}`, { exact: true });

      await setLedgerDay(page, '2026-12-09');

      await saveShortPlan(page, journey);

      await expect(title).toBeVisible();

      await expect(balance('$6,000')).toBeVisible();

      await expect(page.getByText(labels.duration, { exact: true })).toBeVisible();

      await expect(page.getByText(labels.empty, { exact: true })).toBeVisible();

      await expect(recovery).toHaveCount(0);

      await expect(assistant).toHaveCount(0);

      await capture('no-expenses');

      await add.click();

      await expect(heading(page, copy.add)).toBeVisible();

      await expect(title).toHaveCount(0);

      await expect(amount).toBeFocused();

      await expect(amount).toHaveAttribute('inputmode', 'decimal');

      await expectStackedActions([save, button(page, copy.cancel)]);

      await expect(page.getByText(labels.context, { exact: true })).toBeVisible();

      await capture('expense-empty', true);

      const pendingKeys = await page.evaluate(() =>
        Object.keys(sessionStorage).filter((key) => key.startsWith('nive:g1:nive:quick-expense:')),
      );

      expect(pendingKeys).toEqual([]);

      await page.setExtraHTTPHeaders(authClientHeaders());

      await page.reload();

      await expect(heading(page, labels.locked)).toBeVisible();

      await page.getByLabel(copy.pin, { exact: true }).fill(pin);

      await expect(title).toBeFocused();

      await expect(amount).toHaveCount(0);

      await setLedgerDay(page, '2026-12-09');

      await add.click();

      await amount.fill('0');

      await note.fill('Súper de la semana');

      await save.click();

      await expect(amount).toHaveAttribute('aria-invalid', 'true');

      await expect(page.getByRole('alert')).toContainText(labels.invalid);

      await expect(note).toHaveValue('Súper de la semana');

      await capture('expense-error', true);

      await amount.fill('314159.26');

      const draftIsStored = await page.evaluate(() => {
        const values = JSON.stringify([localStorage, sessionStorage]);

        return values.includes('314159.26') || values.includes('Súper de la semana');
      });

      expect(draftIsStored).toBe(false);

      const sessionKey = await page.evaluate(() =>
        Object.keys(sessionStorage).find((key) => key.startsWith('nive:g1:nive:quick-expense:'))!,
      );
      const requestId = await page.evaluate((key) => sessionStorage.getItem(key), sessionKey);

      await page.reload();

      await expect(heading(page, labels.locked)).toBeVisible();

      let releasePull!: () => void;
      const pendingPull = new Promise<void>((resolve) => {
        releasePull = resolve;
      });

      await page.route(
        '**/sync/pull',
        async (route) => {
          await pendingPull;

          await route.continue();
        },
        { times: 1 },
      );

      const pull = page.waitForRequest('**/sync/pull');

      try {
        await page.getByLabel(copy.pin, { exact: true }).fill(pin);

        await pull;

        await expect(amount).toBeFocused();

        await expect(save).toBeDisabled();
      } finally {
        releasePull();
      }

      await expect(save).toBeEnabled();

      const resumedId = await page.evaluate((key) => sessionStorage.getItem(key), sessionKey);

      expect(resumedId).toBe(requestId);

      await expect(amount).toHaveValue('');

      await expect(note).toHaveValue('');

      await setLedgerDay(page, '2026-12-08');

      await amount.fill('1280');

      await note.fill('Súper de la semana');

      const editor = page.locator('.quick-entry');
      const beforeSave = await editor.boundingBox();
      let releasePush!: () => void;

      const pendingPush = new Promise<void>((resolve) => {
        releasePush = resolve;
      });

      await page.route(
        '**/sync/push',
        async (route) => {
          await pendingPush;

          await route.continue();
        },
        { times: 1 },
      );

      const push = page.waitForRequest('**/sync/push');

      try {
        await save.click();

        await push;

        await expect(page.locator('.home-sync [data-sync-status]')).toHaveText(labels.syncing);

        const duringSave = await editor.boundingBox();

        expect(duringSave?.y).toBe(beforeSave?.y);
      } finally {
        releasePush();
      }

      await expect(page.getByRole('status').filter({ hasText: copy.saved })).toBeAttached();

      await expect(add).toBeFocused({ timeout: 20_000 });

      await expect(balance('$4,720')).toBeVisible();

      await expect(recovery).toBeVisible();

      await expect(assistant).toHaveCount(0);

      await capture('attention-words');

      await page.setExtraHTTPHeaders(authClientHeaders());

      const goPersonal = () => page.getByRole('link', { name: 'Personal', exact: true }).click();
      const goHome = () => page.getByRole('link', { name: copy.home, exact: true }).first().click();
      const resume = page.getByRole('link', { name: labels.resume, exact: true });
      const owner = sessionKey.slice('nive:g1:nive:quick-expense:'.length);
      const checkpoint = `nive:g1:nive:welcome:${owner}`;

      await page.evaluate((key) => {
        localStorage.setItem(
          key,
          JSON.stringify({
            version: 2,
            step: 'goal',
            goal: 'spend',
            method: 'web',
            period: 'biweekly',
            limit: '6000',
            security: 'pin',
            vaultCreated: true,
            saveId: crypto.randomUUID(),
            importId: crypto.randomUUID(),
          }),
        );
      }, checkpoint);

      await goPersonal();

      await goHome();

      await expect(recovery).toBeVisible();

      await expect(resume).toHaveCount(0);

      await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), checkpoint)).toBeNull();

      await expect(add).toHaveClass(/\bbg-blue-600\b/);

      await expect(assistant).toHaveCount(0);

      await recovery.click();

      await page.getByLabel(copy.confirmPin, { exact: true }).fill(pin);

      await recovery.click();

      await expect(page.locator('[data-vault-recovery-words] li')).toHaveCount(12, { timeout: 20_000 });

      const confirm = button(page, labels.confirm);

      await expect(confirm).toBeDisabled();

      await page.getByRole('checkbox', { name: labels.savedWords, exact: true }).check();

      await confirm.click();

      await expect(recovery).toHaveCount(0);

      await goPersonal();

      await goHome();

      await expect(assistant).toBeVisible();

      await capture('attention-assistant');

      await button(page, labels.dismiss).click();

      await expect(assistant).toHaveCount(0);

      // The address change applies to auth traffic. Home and Personal share the account budget.
      await page.setExtraHTTPHeaders(authClientHeaders());

      const post = async (value: string, description: string) => {
        await add.click();

        await amount.fill(value);

        await note.fill(description);

        await save.click();

        await expect(add).toBeFocused({ timeout: 20_000 });
      };

      await setLedgerDay(page, '2026-12-09');

      await waitForRequestWindow(20);

      await post('285', 'Recarga del Metro');

      await post('85', 'Tacos de canasta');

      await expect(balance('$4,350')).toBeVisible();

      const list = page.getByRole('region', { name: labels.recent });

      await expect(list.getByRole('listitem').locator('.font-semibold')).toHaveText([
        'Tacos de canasta',
        'Recarga del Metro',
        'Súper de la semana',
      ]);

      await expect(list.getByRole('listitem').getByRole('link')).toHaveCount(0);

      await capture('normal', true);

      await page.setViewportSize({ width: 320, height: 740 });

      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });

      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

      const amountOverflows = await page
        .locator('.home-balance strong')
        .evaluate((element) => element.scrollWidth > element.clientWidth);

      expect(amountOverflows).toBe(false);

      await expect(balance('$4,350')).toBeVisible();

      await page.evaluate(() => {
        document.documentElement.style.removeProperty('font-size');
      });

      await page.setViewportSize(viewport);

      await page.setExtraHTTPHeaders(authClientHeaders());

      await waitForRequestWindow(18);

      await list.getByRole('link', { name: labels.all, exact: true }).click();

      await expect(page).toHaveURL(`/app/${locale}/personal/movements`);

      await expect(page.locator('#personal-movements-title')).toBeFocused({ timeout: 20_000 });

      await goHome();

      await setLedgerDay(page, '2026-12-15');

      await post('4670', 'Renta');

      await expect(page.getByText(labels.overspent, { exact: true })).toBeVisible();

      await expect(page.getByText(labels.lastDay, { exact: true })).toBeVisible();

      await expect(list.getByRole('listitem').locator('.font-semibold')).toHaveText([
        'Renta',
        'Tacos de canasta',
        'Recarga del Metro',
      ]);

      await capture('overspent');

      await setLedgerDay(page, '2026-12-16');

      const setPlan = page.getByRole('link', { name: labels.setPlan, exact: true });

      await expect(setPlan).toHaveAttribute('href', `/app/${locale}/personal/budget`);

      await expect(page.locator('.home-balance')).toHaveCount(0);

      await capture('no-plan');

      await page.setExtraHTTPHeaders(authClientHeaders());

      await waitForRequestWindow(26);

      await setPlan.click();

      await expect(page).toHaveURL(`/app/${locale}/personal/budget`);

      await expect(page.locator('#personal-budgets')).toBeFocused();

      const budgets = page.locator('app-personal-budgets');
      const budgetAccount = budgets.getByLabel(labels.budgetAccount, { exact: true });
      const budgetCategory = budgets.getByLabel(labels.budgetCategory, { exact: true });
      const planned = budgets.getByLabel(labels.planned, { exact: true });

      const frequency = await openMoreOptions(budgets);

      await frequency.getByText(labels.frequency, { exact: true }).click();

      await frequency.getByLabel(labels.schedule, { exact: true }).selectOption('biweekly');

      for (const [category, value] of [
        [labels.mainCategory, '6000'],
        ['Transporte', '400'],
        ['Salidas', '350'],
      ]) {
        await budgets.getByRole('link', { name: labels.createBudget, exact: true }).click();

        await budgetAccount.selectOption({ label: labels.account });

        await budgetCategory.fill(category);

        await planned.fill(value);

        await budgets.getByRole('button', { name: labels.saveBudget, exact: true }).click();

        await expect(budgets.getByRole('status')).toHaveText(labels.budgetSaved);

        await expect(page.locator('[data-sync-status]')).toHaveText(labels.synced, { timeout: 20_000 });

        await personalTopic(page, 'budget');

        await expect(budgets.getByRole('link', { name: new RegExp(category) })).toBeVisible();
      }

      await goHome();

      await expect(balance('$6,750')).toBeVisible();

      await expect(page.getByText(labels.budgetCount, { exact: true })).toBeVisible();

      await expect(assistant).toHaveCount(0);

      await capture('several-budgets');

      const vaultDirectory = '**/api/vault/workspaces?includeDeleting=true';

      await page.route(vaultDirectory, (route) => route.fulfill({ json: { unavailable: true } }));

      await page.goto(`/app/${locale}/home`);

      await expect(page.getByRole('status').filter({ hasText: copy.unavailable, visible: true })).toHaveCount(1);

      await expect(page.locator('.home-balance')).toHaveCount(0);

      await expect(assistant).toHaveCount(0);

      const retry = button(page, labels.retry);

      await expect(retry).toBeVisible();

      await capture('attention-vault-issue', true);

      await page.unroute(vaultDirectory);

      let resumeDiscovery!: () => void;
      const delayedDiscovery = new Promise<void>((resolve) => {
        resumeDiscovery = resolve;
      });

      await page.route(
        vaultDirectory,
        async (route) => {
          await delayedDiscovery;

          await route.continue();
        },
        { times: 1 },
      );

      try {
        await retry.click();

        await expect(page.locator('[data-vault-return-waiting]')).toBeVisible();

        await expectNoVaultFrame(page);
      } finally {
        resumeDiscovery();
      }

      await expect(heading(page, labels.locked)).toBeVisible();

      await page.getByLabel(copy.pin, { exact: true }).fill(pin);

      await expect(title).toBeFocused();

      await expect(retry).toHaveCount(0);
    },
  );
}

test('adds today’s balance after the first expense and keeps it on reload', { tag: '@personal' }, async ({ page }) => {
  test.slow();

  const journey = await shortSignup(page, 'pin', 'es', false);

  await saveShortPlan(page, journey);

  await saveShortExpense(page, journey);

  await page.getByRole('navigation').getByRole('link', { name: 'Personal', exact: true }).click();

  const personal = page.locator('app-personal-index');
  const indexAccount = personal.getByRole('link', { name: 'Ver todas las cuentas', exact: true });

  await expect(indexAccount).toBeVisible();

  await expect(personal.getByRole('link', { name: 'Cuenta principal Sin saldo', exact: true })).toBeVisible();

  await expect(personal.getByText('Tienes', { exact: true })).toHaveCount(0);

  await indexAccount.click();

  const accounts = page.getByRole('region', { name: 'Cuentas', exact: true });

  await expect(accounts.getByText('Agrega cuánto tienes', { exact: true })).toBeVisible();

  await expect(accounts.getByRole('link', { name: /Cuenta principal.*Sin saldo/ })).toBeVisible();

  await accounts.getByRole('link', { name: 'Agregar saldo', exact: true }).click();

  const detail = page.getByRole('region', { name: 'Cuenta principal', exact: true });

  await expect(detail.getByText('¿Cuánto tienes hoy en esta cuenta?', { exact: true })).toBeVisible();

  await detail.getByRole('button', { name: 'Agregar saldo', exact: true }).click();

  const balance = detail.getByLabel('Saldo de hoy', { exact: true });

  await expect(balance).toBeFocused();

  await balance.fill('1717.20');

  await detail.getByRole('button', { name: 'Guardar saldo', exact: true }).click();

  await expect(detail.getByText('$1,717.20', { exact: true })).toBeVisible();

  await expect(vaultSync(page)).toHaveText('Tus datos están sincronizados');

  await page.setExtraHTTPHeaders(authClientHeaders());

  await page.reload();

  await page.getByLabel(journey.copy.pin, { exact: true }).fill(pin);

  await expect(detail.getByText('$1,717.20', { exact: true })).toBeVisible();

  await detail.getByRole('link', { name: 'Volver a Cuentas', exact: true }).click();

  await expect(accounts.getByText('Tienes', { exact: true })).toBeVisible();

  await expect(accounts.getByText('$1,717.20', { exact: true }).filter({ visible: true })).toHaveCount(2);

  await expect(accounts.getByRole('link', { name: /Cuenta principal/ })).toContainText('$1,717.20');

  await personalTopic(page, 'movements');

  await expect(page.getByRole('link', { name: /Demo.*-\$85/ })).toBeVisible();
});
