import { join } from 'node:path';

import type { Page } from '@playwright/test';

import { openOverviewShortcuts } from './support/more-options';
import { expectStackedActions } from './support/action-layout';
import { authClientHeaders, expect, test, waitForRequestWindow } from './support/fixtures';
import { householdSync, openHousehold } from './support/household';
import { setLedgerDay, vaultSync } from './support/ledger';
import { addChartHouseholdExpense } from './support/spending-charts';
import { saveShortPlan, shortSignup, useDeferredRecoveryFixture } from './support/short-signup';
import { pin } from './support/welcome';

const phone = { width: 390, height: 844 };
const today = '2026-12-29';
const personalNote = 'Café con Ana';
const householdNote = 'Súper';
const home = (page: Page) => page.locator('app-home');
const spending = (page: Page) => page.locator('app-home-spending');
const monthly = (page: Page) => spending(page).getByRole('region', { name: 'Gastos de diciembre' });
const upcoming = (page: Page) => spending(page).getByRole('region', { name: 'Próximos gastos' });
const recent = (page: Page) => spending(page).getByRole('region', { name: 'Últimos gastos' });
const open = (page: Page) => monthly(page).getByRole('link', { name: 'Abrir Hogar', exact: true });
const add = (page: Page) => home(page).getByRole('button', { name: 'Agregar gasto', exact: true });
const balance = (page: Page) => home(page).locator('.home-balance strong');

test.use({ viewport: phone, timezoneId: 'America/Mexico_City', reducedMotion: 'reduce' });

test(
  'shows Home first, fills in Household in the background and keeps each total separate',
  {
    tag: ['@household', '@personal', '@vault-unlock'],
  },
  async ({ page }) => {
    test.setTimeout(240_000);

    await prepareHome(page);

    await expect(upcoming(page)).toHaveCount(0);

    await expect(recent(page)).toContainText('Todavía no hay gastos.');

    await capture(page, 'sin-datos');

    await addPersonal(page, '2026-11-21', 'Gasolina', '600');

    await addPersonal(page, today, personalNote, '145', true);

    await expect(monthly(page).getByRole('link', { name: 'Ver gráficas' })).toHaveAttribute(
      'href',
      '/app/es/personal/charts',
    );

    await expect(spending(page).getByText('Hogar', { exact: true })).toHaveCount(0);

    await capture(page, 'sin-hogar');

    await createTestHousehold(page, 'MXN');

    await addChartHouseholdExpense(page, '2026-11-20', 'Luz', '730', 'Recibo de luz');

    await addChartHouseholdExpense(page, '2026-12-28', 'Súper', '2310', householdNote);

    await addRecurring(page);

    await waitForRequestWindow(22);

    const releaseMembership = await holdHouseholdMembership(page);

    await enterHome(page);

    await expect(open(page)).toBeVisible();

    await expect(recent(page)).toContainText(personalNote);

    await expect(recent(page)).not.toContainText(householdNote);

    await expect(home(page).locator('[data-opening-mark].ui-loader')).toHaveCount(0);

    await expect(balance(page)).toHaveText('$5,855');

    await capture(page, 'hogar-cerrado');

    releaseMembership();

    await expect(monthly(page).getByRole('link', { name: 'Hogar', exact: true })).toBeVisible(householdSync);

    await expect(monthly(page).getByRole('link', { name: 'Personal', exact: true })).toHaveAttribute(
      'href',
      '/app/es/personal/charts',
    );

    await expect(monthly(page).getByRole('link', { name: 'Hogar', exact: true })).toHaveAttribute(
      'href',
      '/app/es/household/expenses/charts',
    );

    await expect(monthly(page).locator('.spending-amount')).toHaveText(['$145', '$2,310']);

    await expect(monthly(page)).toContainText('$455 menos que del 1 al 29 de noviembre');

    await expect(monthly(page)).toContainText('$1,580 más que del 1 al 29 de noviembre');

    await expect(balance(page)).toHaveText('$5,855');

    await expect(recent(page).getByRole('listitem').locator('.font-semibold')).toHaveText([
      personalNote,
      householdNote,
      'Gasolina',
    ]);

    const payment = upcoming(page).getByRole('listitem');

    await expect(payment).toContainText('Internet');

    await expect(payment).toContainText('Hogar · Cada mes');

    await expect(payment).toContainText('$739');

    await expect(monthly(page).getByRole('table', { name: 'Gastos de seis meses' }).getByRole('row')).toHaveCount(7);

    await expect(monthly(page).getByRole('columnheader')).toHaveText(['Mes', 'Personal', 'Hogar']);

    await expect(monthly(page).getByRole('row').last().getByRole('cell')).toHaveText(['$145', '$2,310']);

    await checkChartScale(page);

    await auditLayouts(page);

    await capture(page, 'inicio-telefono-claro');

    await capture(page, 'inicio-telefono-oscuro', phone, 'dark');

    await capture(page, 'inicio-escritorio', { width: 1366, height: 900 });

    await monthly(page).getByRole('link', { name: 'Hogar', exact: true }).click();

    await expect(page.locator('app-spending-charts')).toBeVisible(householdSync);

    await expect(spending(page)).toHaveCount(0);

    await page.getByRole('navigation').getByRole('link', { name: 'Inicio', exact: true }).click();

    await expect(monthly(page).locator('.spending-amount')).toHaveText(['$145', '$2,310'], householdSync);

    await broadcastLock(page);

    await expect(page.getByLabel('Tu PIN', { exact: true })).toBeVisible(householdSync);

    await expect(spending(page)).toHaveCount(0);
  },
);

test(
  'keeps Personal usable after a Household failure and shows amounts in two currencies',
  {
    tag: ['@household', '@personal', '@vault-unlock'],
  },
  async ({ page }) => {
    test.setTimeout(240_000);

    await prepareHome(page);

    await addPersonal(page, today, personalNote, '145');

    await createTestHousehold(page, 'USD');

    await addChartHouseholdExpense(page, '2026-12-28', 'Súper', '25', householdNote);

    await waitForRequestWindow(22);

    const membership = await householdMembership(page);
    const failed = page.waitForResponse((response) => response.url().endsWith(membership) && response.status() === 403);

    await page.route(`**${membership}`, (route) =>
      route.fulfill({ status: 403, json: { code: 'scope_access_denied' } }),
    );

    await enterHome(page);

    await failed;

    await expect(open(page)).toBeVisible();

    await expect(recent(page)).toContainText(personalNote);

    await expect(balance(page)).toHaveText('$5,855');

    await page.unroute(`**${membership}`);

    await open(page).click();

    await openSpanishHousehold(page);

    await page.getByRole('navigation').getByRole('link', { name: 'Inicio', exact: true }).click();

    await expect(monthly(page).locator('.spending-amount')).toHaveText(['$145', 'USD 25'], householdSync);

    await expect(monthly(page).getByRole('columnheader')).toHaveText(['Mes', 'Personal']);

    await expect(monthly(page).getByRole('row').last().getByRole('cell')).toHaveText('$145');

    await expect(recent(page)).toContainText('USD 25');

    await expect(monthly(page).locator('.bar.household')).toHaveCount(0);

    await capture(page, 'dos-monedas');
  },
);

async function prepareHome(page: Page) {
  await useDeferredRecoveryFixture(page);

  const journey = await shortSignup(page, 'pin', 'es', false);

  await setLedgerDay(page, today);

  await saveShortPlan(page, journey);
}

async function addPersonal(page: Page, date: string, note: string, amount: string, verifyButtons = false) {
  await setLedgerDay(page, date);

  await add(page).click();

  const save = page.getByRole('button', { name: 'Guardar gasto', exact: true });

  await page.getByLabel('Monto', { exact: true }).fill(amount);

  await page.locator('#quick-note').fill(note);

  if (verifyButtons) {
    await expectStackedActions([save, page.getByRole('button', { name: 'Cancelar', exact: true })]);
  }

  await save.click();

  await expect(recent(page)).toContainText(note);

  await expect(vaultSync(page)).toHaveText('Tus datos están sincronizados');
}

async function createTestHousehold(page: Page, currency: 'MXN' | 'USD') {
  await page.setExtraHTTPHeaders(authClientHeaders());

  await page.goto('/app/en/household');

  await page.getByRole('button', { name: 'Create Household' }).click();

  await page.getByRole('button', { name: 'Use a PIN', exact: true }).click();

  await page.getByLabel('Your PIN', { exact: true }).fill(pin);

  await page.getByLabel('Repeat your PIN', { exact: true }).fill(pin);

  await page.getByRole('button', { name: 'Create PIN' }).click();

  await page.getByLabel('Household name').fill('Casa de Ana');

  await page.getByLabel('Your name', { exact: true }).fill('Ana');

  await page.getByLabel('Currency').selectOption(currency);

  await page.getByRole('button', { name: 'Create my Household' }).click();

  await openHousehold(page, pin);
}

async function addRecurring(page: Page) {
  const overviewMenu = await openOverviewShortcuts(page, 'household');

  await overviewMenu.getByRole('link', { name: 'Recurring', exact: true }).click();

  await page.getByRole('button', { name: 'Add recurring expense' }).click();

  const form = page.getByRole('form', { name: 'New recurring expense' });

  await form.getByLabel('Description').fill('Internet');

  await form.getByLabel('Amount').fill('739');

  await form.getByLabel('Day of month (1–28)').fill('2');

  await form.getByRole('button', { name: 'Save recurring expense' }).click();

  await expect(form).toBeHidden();

  await expect(vaultSync(page)).toHaveText('Your data is synced');
}

async function householdMembership(page: Page): Promise<string> {
  const response = await page.request.get('/api/vault/workspaces');

  expect(response.ok()).toBe(true);

  const directory: unknown = await response.json();
  const { items } = directory as { items: { kind: string; tenantId: string; scopeId: string }[] };
  const family = items.find(({ kind }) => kind === 'family')!;

  return `/api/vault/tenants/${family.tenantId}/scopes/${family.scopeId}/domains/private-resources/devices`;
}

async function holdHouseholdMembership(page: Page) {
  const membership = await householdMembership(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(
    `**${membership}`,
    async (route) => {
      await gate;

      await route.continue();
    },
    { times: 1 },
  );

  return release;
}

async function enterHome(page: Page) {
  await page.goto('/app/es/home');

  await setLedgerDay(page, today);

  await page.getByLabel('Tu PIN', { exact: true }).fill(pin);

  await expect(add(page)).toBeVisible(householdSync);
}

async function openSpanishHousehold(page: Page) {
  // The field is disabled while the vault opens, and may go away without asking for the PIN.
  const input = page.getByLabel('Tu PIN', { exact: true }).and(page.locator('input:enabled'));
  const ready = page.locator('#household-view');

  await expect(input.or(ready).first()).toBeVisible(householdSync);

  const needsPin = await input.isVisible();

  if (needsPin) {
    await input.fill(pin);
  }

  await expect(ready).toBeVisible(householdSync);
}

async function broadcastLock(page: Page) {
  const returnUrl = page.url();
  const lock = page.getByRole('button', { name: 'Bloquear ahora', exact: true });

  await page.getByRole('navigation').getByRole('link', { name: 'Menú', exact: true }).click();

  await page.getByRole('link', { name: 'Seguridad', exact: true }).click();

  await lock.click();

  await expect(lock).toHaveCount(0);

  await page.evaluate(() => history.go(-2));

  await expect(page).toHaveURL(returnUrl);
}

async function checkChartScale(page: Page) {
  const heights = await monthly(page)
    .locator('.chart-bars')
    .last()
    .locator('.bar')
    .evaluateAll((bars) =>
      bars.map((bar) => ({ height: bar.getBoundingClientRect().height, bottom: bar.getBoundingClientRect().bottom })),
    );

  expect(heights).toHaveLength(2);
  expect(heights[0].bottom).toBeCloseTo(heights[1].bottom, 1);
  expect(heights[0].height / heights[1].height).toBeCloseTo(145 / 2310, 2);
}

function luminance(color: string): number {
  const [red, green, blue] = (color.match(/[0-9.]+/g) ?? []).map((channel) => {
    const value = Number(channel) / 255;

    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });

  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

async function checkBarContrast(page: Page) {
  const colors = await monthly(page)
    .locator('.spending-card')
    .evaluate((card) => {
      const bars = [...card.querySelectorAll('.chart-bars')].at(-1)!.querySelectorAll('.bar');

      return {
        background: getComputedStyle(card).backgroundColor,
        bars: Array.from(bars, (bar) => getComputedStyle(bar).backgroundColor),
      };
    });
  const background = luminance(colors.background);
  const contrasts = colors.bars.map((bar) => {
    const color = luminance(bar);

    return (Math.max(color, background) + 0.05) / (Math.min(color, background) + 0.05);
  });

  expect(contrasts).toHaveLength(2);
  expect(Math.min(...contrasts)).toBeGreaterThanOrEqual(3);
}

async function auditLayouts(page: Page) {
  for (const width of [320, 390, 768, 1366, 1920]) {
    await page.setViewportSize({ width, height: 900 });

    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });

      await expect(page.locator('app-root')).toHaveClass(colorScheme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b).*$/);

      await expect
        .poll(() => page.getByRole('main').evaluate((main) => main.scrollWidth - main.clientWidth), {
          message: `${width}px ${colorScheme} should fit the Home viewport`,
        })
        .toBeLessThanOrEqual(1);

      await checkBarContrast(page);
    }
  }

  await page.setViewportSize(phone);

  await page.emulateMedia({ colorScheme: 'light' });
}

async function capture(page: Page, state: string, viewport = phone, colorScheme: 'light' | 'dark' = 'light') {
  const directory = process.env['VIS699_CAPTURES'];

  if (!directory || page.context().browser()?.browserType().name() !== 'chromium') {
    return;
  }

  await page.setViewportSize(viewport);

  await page.emulateMedia({ colorScheme });

  await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

  await page.evaluate(() => document.fonts.ready);

  await expect(page.locator('[data-vault-recovery-words]')).toHaveCount(0);

  await page.getByRole('main').evaluate((main) => main.scrollTo(0, 0));

  const captureLayout = await page.evaluateHandle(() => {
    const layout = document.querySelectorAll<HTMLElement>(
      'app-shell, app-shell > div, [data-slot="shell-panel"], [data-slot="page-scroll"]',
    );
    const saved = [...layout].map((element) => ({ element, overflow: element.style.overflow }));
    const shell = document.querySelector<HTMLElement>('app-shell')!;
    const { height, minHeight } = shell.style;

    shell.style.height = 'auto';
    shell.style.minHeight = '100dvh';
    saved.forEach(({ element }) => {
      element.style.overflow = 'visible';
    });

    return () => {
      shell.style.height = height;
      shell.style.minHeight = minHeight;
      saved.forEach(({ element, overflow }) => {
        element.style.overflow = overflow;
      });
    };
  });

  try {
    await page.screenshot({ path: join(directory, `${state}.png`), animations: 'disabled', fullPage: true });
  } finally {
    await captureLayout.evaluate((restore) => restore());

    await captureLayout.dispose();
  }

  await page.setViewportSize(phone);

  await page.emulateMedia({ colorScheme: 'light' });
}
