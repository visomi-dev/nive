import { join } from 'node:path';

import type { Locator, Page } from '@playwright/test';
import { budgetPeriodContaining, localCalendarDate, nextBudgetPeriod, previousBudgetPeriod } from '@nive/finance';
import { z } from 'zod';

import { openMoreOptions, openOverviewShortcuts } from './support/more-options';
import { expectStackedActions } from './support/action-layout';
import { authClientHeaders, expect, signup, test, waitForRequestWindow } from './support/fixtures';
import {
  createHousehold,
  householdHome,
  householdPin,
  householdSync,
  joinHousehold,
  localPin,
  openHousehold,
} from './support/household';
import { beginMovement, personalTopic, setupPersonalVault, vaultSync } from './support/ledger';
import { approveRuntimeAccount } from './support/runtime';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

async function capture(page: Page, scene: string, narrowAnchor?: Locator) {
  const output = process.env['HOUSEHOLD_PURCHASE_SHOTS'];

  if (!output) {
    return;
  }

  for (const [width, height, colorScheme] of [
    [390, 844, 'light'],
    [390, 844, 'dark'],
    [320, 700, 'light'],
    [1366, 768, 'light'],
    [1920, 1080, 'light'],
  ] as const) {
    await page.setViewportSize({ width, height });

    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });

    await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

    await page.getByRole('main').evaluate(async (main) => {
      await document.fonts.ready;

      main.scrollTo(0, 0);
      window.scrollTo(0, 0);
    });

    if (width === 320 && narrowAnchor) {
      await narrowAnchor.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
    }

    const horizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

    expect(horizontalOverflow, `${scene} at ${width}px`).toBe(false);

    await page.screenshot({
      path: join(output, `${scene}-es-${width}x${height}-${colorScheme}.png`),
      animations: 'disabled',
      fullPage: true,
    });
  }

  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ colorScheme: 'light' });
}

async function installShoppingAudit(page: Page) {
  const path = process.env['HOUSEHOLD_AXE_SCRIPT'];

  if (path) {
    await page.context().addInitScript({ path });
  }
}

async function auditShopping(page: Page) {
  if (!process.env['HOUSEHOLD_AXE_SCRIPT']) {
    return;
  }

  const violations = await page.evaluate(async () => {
    const { axe } = globalThis as unknown as {
      axe: { run: (selector: string) => Promise<{ violations: { id: string; nodes: { target: unknown }[] }[] }> };
    };
    const result = await axe.run('app-household-purchases');

    return result.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }));
  });

  expect(violations).toEqual([]);
}

async function openSharedPurchase(page: Page, home: string) {
  await page.goto(home);

  await openHousehold(page, localPin);

  const overviewMenu = await openOverviewShortcuts(page, 'household');

  await overviewMenu.getByRole('link', { name: 'Shopping', exact: true }).click();

  await page.getByRole('link', { name: /Supermercado/ }).click();

  await expect(page.getByRole('heading', { name: 'Supermercado' })).toBeVisible(householdSync);
}

async function raceChecklistWrites(owner: Page, member: Page) {
  const push = '**/sync/push';
  let releaseOwner!: () => void;
  let releaseMember!: () => void;
  const ownerGate = new Promise<void>((resolve) => {
    releaseOwner = resolve;
  });
  const memberGate = new Promise<void>((resolve) => {
    releaseMember = resolve;
  });

  try {
    await owner.route(
      push,
      async (route) => {
        await ownerGate;

        await route.continue();
      },
      { times: 1 },
    );

    await member.route(
      push,
      async (route) => {
        await memberGate;

        await route.continue();
      },
      { times: 1 },
    );

    const ownerWrite = owner.waitForRequest(push, householdSync);
    const memberWrite = member.waitForRequest(push, householdSync);
    const memberResponse = member.waitForResponse(push, householdSync);

    await Promise.all([owner.context().setOffline(false), member.getByRole('button', { name: /^Tortillas/ }).click()]);

    await Promise.all([ownerWrite, memberWrite]);

    releaseMember();

    const accepted = await memberResponse;

    expect(accepted.ok()).toBe(true);

    const ownerConflict = owner.waitForResponse(
      (response) => response.url().endsWith('/sync/push') && response.status() === 409,
      householdSync,
    );

    releaseOwner();

    await ownerConflict;
  } finally {
    releaseOwner();
    releaseMember();
  }
}

test(
  'reviews a Household shopping plan once and shares the checked items and expense',
  {
    tag: ['@household', '@sync'],
  },
  async ({ page: owner, browser, baseURL, runtime }) => {
    test.setTimeout(400_000);

    const memberContext = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      await installShoppingAudit(owner);

      const member = await memberContext.newPage();
      const email = await signup(owner);
      const memberEmail = await signup(member);

      await owner.goto('/app/en/personal');

      await setupPersonalVault(owner, 'pin');

      await householdHome(owner);

      await createHousehold(owner);

      await joinHousehold(owner, member, memberEmail, 'Marina de prueba');

      const memberHome = member.url();

      await member.goto('about:blank');

      const local = await runtime(new URL(owner.url()).origin);

      await approveRuntimeAccount(owner, local, email);

      await waitForRequestWindow(30);

      const link = local.command(['household', 'link']);

      await link.respond('New household vault PIN: ', '208146');

      await link.respond('Confirm new household vault PIN: ', '208146');

      const approvalUrl = await link.approvalUrl();
      const approval = new URL(approvalUrl);
      const scopeId = z.uuid().parse(approval.searchParams.get('scopeId'));
      const code = /^Vault pairing code: (\d{8})$/m.exec(link.output())![1];

      await waitForRequestWindow(30);

      await owner.goto(approval.href);

      await owner.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

      await openHousehold(owner, householdPin);

      await owner.getByRole('link', { name: 'Review request', exact: true }).click();

      await owner.getByLabel('Pairing code', { exact: true }).fill(code);

      await owner.getByLabel('Your PIN', { exact: true }).fill(householdPin);

      await owner.getByRole('button', { name: 'Approve this device', exact: true }).click();

      await link.success();

      await waitForRequestWindow(20);

      await owner.goto('/app/es/household');

      await owner.getByLabel('Tu PIN', { exact: true }).fill(householdPin);

      const months = owner.locator('#household-overview-months-toggle');

      await expect(months).toBeVisible();

      await capture(owner, '10-household-home', months);

      const overviewMenu = await openOverviewShortcuts(owner, 'household');

      await overviewMenu.getByRole('link', { name: 'Compras', exact: true }).click();

      await expect(owner.getByText('Haz la lista de lo que van a comprar.')).toBeVisible(householdSync);

      await expect(owner.getByText('Total estimado', { exact: true })).toHaveCount(0);

      await expect(owner.getByRole('button', { name: 'Planear una compra' })).toBeEnabled();

      await capture(owner, '01-empty');

      const period = budgetPeriodContaining('biweekly', localCalendarDate());
      const nextPeriod = nextBudgetPeriod(period);
      const month = period.start.slice(0, 7);
      const prior = previousBudgetPeriod(budgetPeriodContaining('monthly', period.start)).start;
      const secondDate = `${month}-${String(Number(period.start.slice(8)) + 4).padStart(2, '0')}`;
      const purchaseId = crypto.randomUUID();
      const reviews: string[] = [];
      const mcp = await local.connectMcp((message) => {
        reviews.push(message);

        return { action: 'accept' };
      });

      try {
        const members = z.object({
          data: z.object({
            totals: z.object({
              members: z.array(z.object({ id: z.uuid() })),
            }),
          }),
        });
        const current = await mcp.call('nive_household_month', { scopeId, month });
        const payerId = members.parse(current.structuredContent).data.totals.members[0].id;

        const past = await mcp.call('nive_household_expense_add', {
          scopeId,
          value: {
            id: crypto.randomUUID(),
            description: 'Pan del mes pasado',
            payerId,
            date: prior,
            amountMinor: '10500',
          },
        });

        expect(past.structuredContent).toMatchObject({ status: 'applied' });

        const priorApprovals = reviews.length;
        const created = await mcp.call('nive_household_purchase_create', {
          scopeId,
          purchases: [
            {
              id: purchaseId,
              date: period.start,
              name: 'Supermercado',
              group: 'Despensa',
              items: [
                { id: crypto.randomUUID(), name: 'Frijol', quantity: '1.5', unit: 'kg', unitPriceMinor: '5000' },
                { id: crypto.randomUUID(), name: 'Manzanas', unitPriceMinor: '3500' },
                { id: crypto.randomUUID(), name: 'Tortillas' },
                { id: crypto.randomUUID(), name: 'Limones' },
              ],
            },
            {
              id: crypto.randomUUID(),
              date: secondDate,
              name: 'Mercado',
              group: 'Despensa',
              manualEstimateMinor: '22000',
            },
            {
              id: crypto.randomUUID(),
              date: secondDate,
              name: 'Jabón y esponjas',
              group: 'Limpieza',
              manualEstimateMinor: '12000',
            },
            {
              id: crypto.randomUUID(),
              date: nextPeriod.start,
              name: 'Verduras de temporada',
            },
            {
              id: crypto.randomUUID(),
              date: nextPeriod.end,
              name: 'Suministros de limpieza',
              manualEstimateMinor: '18550',
            },
          ],
        });

        expect(created.structuredContent).toMatchObject({ status: 'applied' });
        expect(reviews).toHaveLength(priorApprovals + 1);
        expect(reviews.at(-1)).toContain('Supermercado');
        expect(reviews.at(-1)).toContain('Mercado');
        expect(reviews.at(-1)).toContain('Update your connected AI assistants');

        const pending = await mcp.call('nive_household_to_pay', { scopeId, date: period.end });
        const payload = z
          .object({ status: z.literal('ok'), data: z.record(z.string(), z.unknown()) })
          .parse(pending.structuredContent);
        const cli = local.command(['household', 'to-pay', '--scope', scopeId, '--date', period.end, '--json']);

        await cli.success();

        expect(payload).toMatchObject({
          status: 'ok',
          data: { next: { period: nextPeriod, totalMinor: '18550', withoutAmount: 1 } },
        });

        expect(JSON.parse(cli.output().trimEnd().split('\n').at(-1)!)).toEqual(payload);

        expect(reviews).toHaveLength(priorApprovals + 1);

        await waitForRequestWindow();

        await expect(vaultSync(owner)).toHaveText('Tus datos están sincronizados', householdSync);

        const list = owner.getByRole('region', { name: 'Por comprar' }).getByRole('list');

        await expect(list.getByRole('listitem')).toHaveCount(3, householdSync);

        await expect(owner.getByText('Limpieza', { exact: true }).first()).toBeVisible();

        await capture(owner, '02-plan');

        const supermarket = list.getByRole('link', { name: /^Supermercado.*0 de 4 artículos/ });

        await expect(supermarket.locator('svg[aria-hidden="true"]')).toBeVisible();

        await expect(owner.getByText('Queda del estimado')).toHaveCount(0);

        await expect(owner.getByRole('region', { name: 'Estimado por grupo' }).getByText('Limpieza')).toBeVisible();

        await owner.getByRole('main').getByRole('link', { name: 'Hogar', exact: true }).click();

        const toPay = owner.getByRole('region', { name: 'Por pagar' });
        const payments = toPay.getByRole('link');
        const showAll = toPay.getByRole('button', { name: 'Ver todos los pagos' });

        await expect(payments).toHaveCount(4);

        await expect(payments.last()).toContainText('Sin monto');

        await expect(payments.last().locator('time')).toHaveAttribute('datetime', nextPeriod.start);

        await showAll.focus();

        await showAll.press('Enter');

        const showFewer = toPay.getByRole('button', { name: 'Ver menos pagos' });

        await expect(showFewer).toHaveAttribute('aria-expanded', 'true');

        await expect(showFewer).toBeFocused();

        await expect(payments).toHaveCount(5);

        await toPay.getByRole('link', { name: /^Supermercado/ }).click();

        await expect(owner.getByRole('heading', { name: 'Supermercado' })).toBeVisible();

        const beans = owner.getByRole('button', { name: /^Frijol/ });

        await expect(beans).toHaveAttribute('aria-pressed', 'false');

        const checklist = owner.locator('app-household-purchases');
        const pantry = checklist.getByRole('list', { name: 'Despensa' });
        const record = owner.getByRole('button', { name: 'Registrar compra', exact: true });

        await expect(checklist.getByRole('button', { name: 'Agregar artículo' })).toBeVisible();

        await expect(pantry.getByRole('button', { name: 'Editar Frijol', exact: true })).toBeVisible();

        await expect(pantry.getByRole('listitem').first()).toContainText('Frijol');

        const actions = await openMoreOptions(owner);

        await expect(actions.locator('button[app-action-row]')).toHaveText([
          'Editar compra',
          'Repetir compra',
          'Archivar compra',
          'Eliminar compra',
        ]);

        const actionRows = await actions.locator('button[app-action-row]').evaluateAll((rows) =>
          rows.map((row) => {
            const { x, y, width, height } = row.getBoundingClientRect();

            return { x, y, width, height };
          }),
        );

        let previousBottom = 0;

        for (const row of actionRows) {
          expect(row.height).toBeGreaterThanOrEqual(44);
          expect(row.x).toBe(actionRows[0].x);
          expect(row.width).toBe(actionRows[0].width);
          expect(row.y).toBeGreaterThanOrEqual(previousBottom);
          previousBottom = row.y + row.height;
        }

        await owner.keyboard.press('Escape');

        await owner.setViewportSize({ width: 320, height: 700 });

        await expect
          .poll(() =>
            owner.locator('[data-slot="page-scroll"]').evaluate((scroll) => scroll.scrollWidth - scroll.clientWidth),
          )
          .toBe(0);

        const recordBounds = await record.boundingBox();
        const pantryBounds = await pantry.boundingBox();

        expect(recordBounds?.width).toBe(pantryBounds?.width);
        expect(recordBounds?.height).toBeGreaterThanOrEqual(50);

        await auditShopping(owner);

        await owner.setViewportSize({ width: 390, height: 844 });

        await capture(owner, '03-purchase');

        await openSharedPurchase(member, memberHome);

        await waitForRequestWindow();

        await owner.context().setOffline(true);

        await beans.focus();

        await beans.press('Space');

        await expect(pantry.getByRole('button', { name: /^Frijol/ })).toHaveAttribute('aria-pressed', 'true');

        await expect(beans).toBeFocused();

        await expect(pantry.getByRole('listitem').first()).toContainText('Frijol');

        await owner.getByRole('button', { name: /^Manzanas/ }).tap();

        await expect(beans).toHaveAttribute('aria-pressed', 'true');

        await expect(owner.getByRole('button', { name: /^Manzanas/ })).toHaveAttribute('aria-pressed', 'true');

        await expect(owner.getByText('Tus marcas siguen pendientes de guardar.')).toBeVisible();

        await capture(owner, '08-offline-ticks', owner.getByRole('button', { name: /^Limones/ }));

        const tortillaList = checklist.getByRole('list', { name: 'Panadería' });
        const tortillaOrder = await tortillaList.getByRole('listitem').allTextContents();

        expect(tortillaOrder[0]).toContain('Tortillas');

        await raceChecklistWrites(owner, member);

        await expect(owner.getByText('Tus marcas siguen pendientes de guardar.')).toBeHidden(householdSync);

        await expect(owner.getByRole('button', { name: /^Tortillas/ })).toHaveAttribute(
          'aria-pressed',
          'true',
          householdSync,
        );

        await expect(beans).toHaveAttribute('aria-pressed', 'true');

        await expect(owner.getByRole('button', { name: /^Limones/ })).toContainText('Sin precio');

        await expect(tortillaList.getByRole('listitem')).toHaveText(tortillaOrder);

        await capture(owner, '04-partly-checked');

        await waitForRequestWindow();

        await owner.getByRole('button', { name: /^Limones/ }).tap();

        const flushedOnLeave = owner.waitForResponse(
          (response) => response.url().endsWith('/sync/push') && response.ok(),
          householdSync,
        );

        await owner.getByRole('main').getByRole('link', { name: 'Compras', exact: true }).click();

        await flushedOnLeave;

        await owner
          .getByRole('region', { name: 'Por comprar' })
          .getByRole('link', { name: /Supermercado/ })
          .click();

        await expect(owner.getByRole('button', { name: /^Limones/ })).toHaveAttribute('aria-pressed', 'true');

        await expect(owner.getByText('Todo listo', { exact: true })).toBeVisible();

        await owner.getByRole('button', { name: 'Registrar compra' }).click();

        await owner.getByLabel('Monto pagado').fill('112.50');

        await expectStackedActions([
          owner.getByRole('button', { name: 'Guardar compra', exact: true }),
          owner.getByRole('button', { name: 'Cancelar', exact: true }),
        ]);

        await capture(owner, '05-recording', owner.getByLabel('Pagó', { exact: true }));

        await owner.getByRole('button', { name: 'Guardar compra' }).click();

        await expect(owner.getByRole('link', { name: 'Ver gasto' })).toBeVisible(householdSync);

        await expect(owner.getByText('Diferencia con el estimado')).toBeVisible();

        await expect(checklist.getByRole('listitem')).toHaveCount(4);

        await expect(checklist.getByRole('list').getByRole('button')).toHaveCount(0);

        await capture(owner, '06-recorded');

        await owner.getByRole('main').getByRole('link', { name: 'Compras', exact: true }).click();

        await expect(owner.getByText('Queda del estimado')).toBeVisible();

        const bought = owner.getByRole('region', { name: 'Compradas' });

        await expect(list.getByRole('link', { name: /^Supermercado/ })).toHaveCount(0);

        await bought.getByRole('link', { name: /^Supermercado.*Todo listo/ }).click();

        await expect(member.getByText('Paid', { exact: true })).toBeVisible(householdSync);

        await expect(member.getByRole('listitem').filter({ hasText: 'Frijol' }).getByLabel('Checked')).toBeVisible();

        await member.getByRole('link', { name: 'View expense' }).click();

        await expect(member.getByText('Despensa', { exact: true })).toBeVisible();

        await waitForRequestWindow();

        const recordedPurchaseOptions = await openMoreOptions(owner);

        await recordedPurchaseOptions.getByRole('button', { name: 'Eliminar compra', exact: true }).click();

        await expect(owner.getByRole('heading', { name: '¿Eliminar esta compra?' })).toBeVisible();

        await expect(owner.getByText('El gasto se queda en tu Hogar.')).toBeVisible();

        await expectStackedActions([
          owner.getByRole('button', { name: 'Eliminar compra', exact: true }),
          owner.getByRole('button', { name: 'Cancelar', exact: true }),
        ]);

        await capture(owner, '09-delete-confirmation');

        await owner.getByRole('button', { name: 'Eliminar compra', exact: true }).click();

        await expect(owner.getByRole('heading', { name: 'Compras' })).toBeVisible(householdSync);

        await expect(owner.getByRole('link', { name: /Supermercado/ })).toHaveCount(0);

        await owner.getByRole('main').getByRole('link', { name: 'Hogar', exact: true }).click();

        await owner.getByRole('link', { name: 'Ver todos', exact: true }).click();

        const monthToggle = owner.locator('#household-expense-months-toggle');

        await monthToggle.click();

        await expect(owner.getByText('Supermercado', { exact: true })).toBeVisible();

        const monthRow = owner
          .locator('#household-expense-months')
          .getByRole('button')
          .filter({ has: owner.locator(`time[datetime="${prior.slice(0, 7)}"]`) });

        await expect(monthRow).toContainText('$105');

        await capture(owner, '07-months');

        await monthRow.click();

        await expect(monthToggle).toBeFocused();

        await expect(owner.getByText('Pan del mes pasado', { exact: true })).toBeVisible();
      } finally {
        await mcp.close();
      }
    } finally {
      await memberContext.close();
    }
  },
);

async function seedCurrencyExpense(page: Page, date: string, currency: 'MXN' | 'USD') {
  const name = currency === 'MXN' ? 'Efectivo' : 'Dólares';

  await personalTopic(page, 'accounts');

  await page.getByRole('link', { name: 'Add account', exact: true }).click();

  const accounts = page.locator('app-personal-accounts');

  await accounts.getByLabel('Account name', { exact: true }).fill(name);

  await accounts.getByLabel('Currency', { exact: true }).selectOption(currency);

  await accounts.getByRole('button', { name: 'Add account', exact: true }).click();

  await expect(accounts.getByRole('status')).toHaveText('Account added.');

  const editor = await beginMovement(page, 'Expense');

  await editor.getByText('Change note, account or date', { exact: true }).click();

  await editor.getByLabel('Source account', { exact: true }).selectOption({ label: `${name} (${currency})` });

  await editor.getByLabel('Date', { exact: true }).fill(date);

  await editor.getByLabel('Amount', { exact: true }).fill(currency === 'MXN' ? '180' : '12.50');

  await editor.getByRole('button', { name: 'Save movement', exact: true }).click();

  await expect(page.locator('app-personal-movements').getByRole('status')).toHaveText('Movement saved.');
}

test('lists Personal spending separately for two currencies', { tag: '@personal' }, async ({ page }) => {
  test.setTimeout(150_000);

  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin');

  const today = localCalendarDate();

  await seedCurrencyExpense(page, today, 'MXN');

  await seedCurrencyExpense(page, today, 'USD');

  await waitForRequestWindow(20);

  await page.goto('/app/es/personal/movements');

  await page.getByLabel('Tu PIN', { exact: true }).fill('048261');

  const panel = page.locator('#personal-movement-months');

  await page.locator('#personal-movement-months-toggle').click();

  const row = panel.getByRole('button', { name: /\$180.*USD/ });

  await expect(row).toContainText(/\$180\b/);

  await expect(row).toContainText(/USD\s*12\.50/);

  await capture(page, '11-personal-months');

  await row.click();

  await expect(panel.getByRole('button', { name: /\$180.*USD/ })).toHaveCount(0);
});
