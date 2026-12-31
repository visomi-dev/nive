import { join } from 'node:path';

import { localCalendarDate } from '@nive/finance';
import type { Locator, Page } from '@playwright/test';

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
import { createLedgerAccount, seedLedgerMovement, setupPersonalVault, vaultSync } from './support/ledger';
import { moreOptionsTrigger, openMoreOptions } from './support/more-options';

const enabled = process.env['E2E_HOUSEHOLD_ACCOUNTS'] === 'on';
const first = 'Cuenta de la casa';
const second = 'Ahorro para reparaciones';
const pin = '072461';
const spanish = {
  home: 'Hogar',
  add: 'Agregar cuenta',
  accountName: 'Nombre de la cuenta',
  balance: 'Saldo en la fecha de apertura',
  save: 'Guardar cuenta',
  cancel: 'Cancelar',
};
const english = {
  home: 'Household',
  add: 'Add account',
  accountName: 'Account name',
  balance: 'Balance on opening date',
  save: 'Save account',
  cancel: 'Cancel',
};

test.use({ viewport: { width: 390, height: 844 }, locale: 'es-MX', reducedMotion: 'reduce', actionTimeout: 25_000 });

const main = (page: Page) => page.getByRole('main');
const exact = (name: string) => ({ name, exact: true });
const button = (page: Page, name: string) => main(page).getByRole('button', exact(name));
const link = (page: Page, name: string) => main(page).getByRole('link', exact(name));
const input = (page: Page, name: string) => main(page).getByLabel(name, { exact: true });
const accountLink = (page: Page, name: string) => main(page).getByRole('link', { name: new RegExp(`^${name}`) });

async function startHousehold(page: Page, withMovement = false) {
  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  if (withMovement) {
    await createLedgerAccount(page, 'Mi cuenta personal');

    await seedLedgerMovement(page, 'Mi cuenta personal', {
      kind: 'expense',
      date: localCalendarDate(),
      amountMinor: '35000',
      note: 'Dinero para la casa',
    });
  }

  await waitForRequestWindow(25);

  await householdHome(page);

  await createHousehold(page, { name: 'Casa de los Olivos', owner: 'Lucía' });
}

async function addAccount(page: Page, words: typeof english, name: string, opening: string) {
  await waitForRequestWindow(20);

  await link(page, words.add).click();

  await expectStackedActions([button(page, words.save), link(page, words.cancel)], {
    group: button(page, words.save).locator('..'),
  });

  await input(page, words.accountName).fill(name);

  await input(page, words.balance).fill(opening);

  await button(page, words.save).click();

  await expect(main(page).getByRole('heading', exact(name))).toBeVisible(householdSync);
}

async function unlockInSpanish(page: Page, ready: Locator, code: string) {
  const unlock = input(page, 'Tu PIN');

  await expect(unlock.or(ready).first()).toBeVisible(householdSync);

  const locked = await unlock.isVisible();

  if (locked) {
    await unlock.fill(code);
  }

  await expect(ready).toBeVisible(householdSync);
}

async function expectBalance(page: Page, name: string, match: RegExp) {
  const group = main(page).getByRole('region', exact(name));

  await expect(group.getByText(match)).toBeVisible(householdSync);
}

async function expectWidth(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });

  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

async function capture(
  page: Page,
  name: string,
  { dark = false, desktop = false, reveal }: { dark?: boolean; desktop?: boolean; reveal?: Locator } = {},
) {
  const directory = process.env['VIS704_CAPTURES'];

  if (!directory || test.info().project.name !== 'auth-chromium') {
    return;
  }

  await expectWidth(page, desktop ? 1366 : 390, desktop ? 900 : 844);

  await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light', reducedMotion: 'reduce' });

  await expect(page.locator(dark ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

  await main(page).evaluate(async (element) => {
    await document.fonts.ready;

    element.scrollTo(0, 0);
    window.scrollTo(0, 0);
  });

  await reveal?.scrollIntoViewIfNeeded();

  await page.screenshot({ path: join(directory, `${name}.png`), animations: 'disabled', fullPage: true });
}

test.describe('Household accounts on', () => {
  // eslint-disable-next-line playwright/no-skipped-test -- This suite requires the enabled fixture.
  test.skip(!enabled, 'Requires the Household accounts setting');

  test(
    'moves money, edits and voids it from the other account, and shares balances with a member',
    {
      tag: ['@household'],
    },
    async ({ page, browser, baseURL }) => {
      test.setTimeout(360_000);

      await startHousehold(page);

      await addAccount(page, english, first, '1200');

      await expect(button(page, 'Move to another account')).toHaveCount(0);

      await link(page, english.home).click();

      await addAccount(page, english, second, '-25');

      await expectBalance(page, second, /-MX\$25|-MXN\s*25|−MXN\s*25/);

      await expectStackedActions([link(page, 'Add money'), button(page, 'Move to another account')], {
        group: link(page, 'Add money').locator('..'),
      });

      await expectWidth(page, 320, 700);

      await page.emulateMedia({ colorScheme: 'dark' });

      await expect(page.locator('app-root.dark')).toHaveCount(1);

      await waitForRequestWindow(25);

      await button(page, 'Move to another account').focus();

      await page.keyboard.press('Enter');

      await expect(main(page).getByRole('heading', exact('Move to another account'))).toBeFocused();

      await expect(input(page, 'To account')).toHaveAccessibleName('To account');

      await expect(input(page, 'To account')).toHaveValue('');

      await input(page, 'To account').selectOption({ label: first });

      await input(page, 'Amount').fill('150');

      await input(page, 'Date').fill('2000-01-01');

      await button(page, 'Save transfer').click();

      await expect(
        main(page)
          .getByRole('alert')
          .filter({ hasText: /on or after/ }),
      ).toBeVisible();

      await input(page, 'Date').fill(localCalendarDate());

      await button(page, 'Save transfer').click();

      await expect(main(page).getByText(`To ${first}`, { exact: true })).toBeVisible(householdSync);

      await link(page, 'Household').click();

      await expect(page.locator('[data-household-spent]')).toHaveText(/\$0/);

      await accountLink(page, first).click();

      await expectBalance(page, first, /1,350/);

      await waitForRequestWindow(22);

      const transferRow = main(page)
        .getByRole('listitem')
        .filter({ hasText: `From ${second}` });
      const transferLabel = /^More options for transfer \(From Ahorro para reparaciones, /;

      await expect(transferRow.getByRole('button')).toHaveCount(1);

      const editOptions = await openMoreOptions(transferRow, 'Enter', transferLabel);

      await editOptions.getByRole('button', exact('Edit transfer')).click();

      await expect(main(page).getByRole('heading', exact('Edit transfer'))).toBeFocused();

      await input(page, 'Amount').fill('200');

      await button(page, 'Save transfer').click();

      await expectBalance(page, first, /1,400/);

      await waitForRequestWindow(22);

      const voidOptions = await openMoreOptions(transferRow, undefined, transferLabel);

      await voidOptions.getByRole('button', exact('Void transfer')).click();

      await expect(main(page).getByRole('heading', exact('Void this transfer?'))).toBeFocused();

      await main(page)
        .getByRole('region', exact('Void this transfer?'))
        .getByRole('button', exact('Void transfer'))
        .click();

      await expectBalance(page, first, /1,200/);

      await expect(main(page).getByText(/Voided/)).toBeVisible();

      await expect(moreOptionsTrigger(transferRow, transferLabel)).toHaveCount(0);

      await expectWidth(page, 1366, 900);

      await link(page, 'Household').click();

      await waitForRequestWindow(22);

      await link(page, 'Add expense').click();

      await input(page, 'Household account').selectOption({ label: first });

      await expect(input(page, 'Account label (optional)')).toHaveCount(0);

      await input(page, 'Amount').fill('45');

      await input(page, 'Description').fill('Synthetic utilities');

      await button(page, 'Save transaction').click();

      await expect(main(page).getByText('Synthetic utilities', { exact: true })).toBeVisible(householdSync);

      await link(page, 'Household').click();

      const field = main(page).locator('[data-household-field]');
      const paid = main(page).getByRole('region', exact('Who paid'));

      await expect(paid).toBeVisible();

      const fieldBounds = await field.boundingBox();
      const paidBounds = await paid.boundingBox();

      expect(paidBounds!.x).toBeGreaterThan(fieldBounds!.x + fieldBounds!.width);
      expect(paidBounds!.y).toBeCloseTo(fieldBounds!.y, 0);

      const context = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

      try {
        const member = await context.newPage();
        const email = await signup(member);

        await joinHousehold(page, member, email, 'Synthetic member');

        await waitForRequestWindow();

        await member.goto('/app/en/household');

        await openHousehold(member, localPin);

        await accountLink(member, first).click();

        await expectBalance(member, first, /1,155/);
      } finally {
        await context.close();
      }
    },
  );

  test(
    'keeps existing account edits and history available when the setting is absent',
    {
      tag: ['@household'],
    },
    async ({ page }) => {
      test.setTimeout(150_000);

      await startHousehold(page);

      await addAccount(page, english, first, '1200');

      let rosterRead = false;

      await page.route('**/devices', async (route) => {
        const response = await route.fetch();
        const payload: Record<string, unknown> = await response.json();
        const { householdAccounts, ...roster } = payload;

        expect(householdAccounts).toBe(true);

        await route.fulfill({ response, json: roster });

        rosterRead = true;
      });

      await waitForRequestWindow(25);

      await page.goto('/app/en/household');

      await openHousehold(page, householdPin);

      await expect.poll(() => rosterRead).toBe(true);

      await accountLink(page, first).click();

      const details = main(page).getByRole('region', exact(first));
      const archiveOptions = await openMoreOptions(details);

      await archiveOptions.getByRole('button', exact('Archive account')).click();

      const archiveReview = main(page).getByRole('region', { name: /Archive this account/ });

      await expect(archiveReview.getByRole('heading')).toBeFocused();

      await archiveReview.getByRole('button', exact('Cancel')).click();

      const editOptions = await openMoreOptions(details);

      await editOptions.getByRole('link', exact('Edit account')).click();

      await input(page, 'Opening balance').fill('1300');

      await button(page, 'Save account').click();

      await expectBalance(page, first, /1,300/);

      // A late roster read must not outlive the test.
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    },
  );

  test(
    'uses the Spanish account and Personal contribution forms',
    {
      tag: ['@household'],
    },
    async ({ page }) => {
      test.setTimeout(360_000);

      await startHousehold(page, true);

      await waitForRequestWindow(25);

      await page.goto('/app/es/household');

      await unlockInSpanish(page, link(page, spanish.add), householdPin);

      await link(page, spanish.add).click();

      await expect(input(page, spanish.accountName)).toHaveAccessibleName(spanish.accountName);

      await input(page, spanish.accountName).fill(first);

      await input(page, spanish.balance).fill('4600');

      await capture(page, '03-crear-cuenta');

      await button(page, spanish.save).click();

      await expectBalance(page, first, /4,600/);

      await link(page, spanish.home).click();

      await addAccount(page, spanish, second, '850');

      await waitForRequestWindow(25);

      await accountLinkFromDetail(page);

      await button(page, 'Mover a otra cuenta').click();

      await input(page, 'Cuenta de destino').selectOption({ label: second });

      await input(page, 'Monto').fill('750');

      await expectStackedActions([button(page, 'Guardar transferencia'), button(page, 'Cancelar')], {
        group: button(page, 'Guardar transferencia').locator('..'),
      });

      await capture(page, '06-transferencia', { reveal: button(page, 'Cancelar') });

      await button(page, 'Guardar transferencia').click();

      await expectBalance(page, first, /3,850/);

      await link(page, spanish.home).click();

      await waitForRequestWindow(25);

      await link(page, 'Agregar gasto').click();

      await input(page, 'Cuenta del Hogar').selectOption({ label: first });

      await input(page, 'Monto').fill('280');

      await input(page, 'Descripción').fill('Servicio de agua');

      await expectStackedActions([button(page, 'Guardar movimiento'), link(page, 'Cancelar')], {
        group: button(page, 'Guardar movimiento').locator('..'),
      });

      await capture(page, '04-gasto');

      await button(page, 'Guardar movimiento').click();

      await expect(main(page).getByText('Servicio de agua', { exact: true })).toBeVisible(householdSync);

      await link(page, spanish.home).click();

      await expect(page.locator('[data-household-spent]')).toContainText('280');

      await expectWidth(page, 320, 700);

      await capture(page, '01-hogar');

      await capture(page, '07-hogar-oscuro', { dark: true });

      await capture(page, '09-hogar-escritorio', { desktop: true });

      await accountLink(page, first).click();

      await expectBalance(page, first, /3,570/);

      await capture(page, '02-cuenta');

      await capture(page, '08-cuenta-oscura', { dark: true });

      await page.emulateMedia({ colorScheme: 'light' });

      await waitForRequestWindow(30);

      await page.goto('/app/es/personal/movements');

      const movement = main(page).getByRole('link', { name: /Dinero para la casa/ });

      await unlockInSpanish(page, movement, pin);

      await movement.click();

      const detailUrl = page.url();

      await waitForRequestWindow(28);

      await button(page, 'Compartir con el hogar').click();

      const shareKind = main(page).getByRole('combobox', exact('Compartir como'));

      await unlockInSpanish(page, shareKind, householdPin);

      await shareKind.selectOption('contribution');

      await input(page, 'Cuenta de destino').selectOption({ label: first });

      await expectStackedActions([button(page, 'Compartir aportación'), button(page, 'Cancelar el envío')], {
        group: button(page, 'Compartir aportación').locator('..'),
      });

      await capture(page, '05-aportacion-personal');

      await waitForRequestWindow(32);

      await button(page, 'Compartir aportación').click();

      await expect(page).toHaveURL(detailUrl, householdSync);

      await expect(main(page).getByText(/Transferencia\s*·/)).toBeVisible(householdSync);

      await expect(main(page).getByText('Ya está en tu hogar', { exact: true })).toBeVisible();

      await expect(button(page, 'Compartir con el hogar')).toHaveCount(0);

      await waitForRequestWindow(25);

      await page.goto('/app/es/household');

      await unlockInSpanish(page, accountLink(page, first), householdPin);

      await accountLink(page, first).click();

      await expectBalance(page, first, /3,920/);
    },
  );
});

async function accountLinkFromDetail(page: Page) {
  await link(page, spanish.home).click();

  await accountLink(page, first).click();
}

test.describe('Household accounts off', () => {
  // eslint-disable-next-line playwright/no-skipped-test -- This suite requires the default-off fixture.
  test.skip(enabled, 'Requires the default-off Household setting');

  test('keeps the account controls out of an existing-style ledger', { tag: ['@household'] }, async ({ page }) => {
    test.setTimeout(150_000);

    await startHousehold(page);

    await expect(link(page, 'Add account')).toHaveCount(0);

    await waitForRequestWindow(25);

    await page.goto('/app/en/household/accounts/add');

    await openHousehold(page, householdPin);

    await expect(main(page).getByRole('heading', exact('New Household account'))).toHaveCount(0);

    await link(page, 'Add expense').click();

    await expect(input(page, 'Household account')).toHaveCount(0);

    await expect(input(page, 'Account label (optional)')).toBeVisible();

    await input(page, 'Amount').fill('2');

    await input(page, 'Description').fill('Synthetic unlinked expense');

    await button(page, 'Save transaction').click();

    await expect(main(page).getByText('Synthetic unlinked expense', { exact: true })).toBeVisible(householdSync);

    await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);
  });
});
