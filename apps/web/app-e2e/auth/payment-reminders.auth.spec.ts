import { randomUUID } from 'node:crypto';

import type { Page } from '@playwright/test';

import { ensureAppWorkerControlsPage } from '../support/app-worker';

import { expect, isolatedPool, signup, surfacePath, test as authTest } from './support/fixtures';
import { personalTopic, setupPersonalVault, vaultSync } from './support/ledger';
import {
  clickSystemNotification,
  fakePush,
  scopedWindowVisibility,
  systemNotifications,
  trackAppPush,
  waitForAppWorker,
} from './support/push';

// Chromium headless shell denies native notifications even after Playwright grants permission.
const test = authTest.extend({
  channel: async ({ browserName, channel }, use) => {
    await use(browserName === 'chromium' ? 'chromium' : channel);
  },
});

test.use({ serviceWorkers: 'allow' });

const reminderApi = '/api/notifications/payment-reminders';
const debtName = 'Synthetic credit card';
const pin = '048261';
const noticeText = 'You have a payment to review.';
const scheduledDay = '2099-03-31';

const debtLink = (page: Page) => page.getByRole('link', { name: new RegExp(debtName) });

async function createReminderDebt(page: Page) {
  const owner = await signup(page);

  await page.goto(surfacePath('vault', '/en/menu/preferences'));

  await ensureAppWorkerControlsPage(page, 'en');

  await page.goto(surfacePath('vault', '/en/personal'));

  await setupPersonalVault(page, 'pin', pin);

  await personalTopic(page, 'debts');

  await page.getByRole('link', { name: 'Add debt', exact: true }).click();

  await page.getByLabel('Account name', { exact: true }).fill(debtName);

  await page.getByLabel('Account type', { exact: true }).selectOption('credit_card');

  await page.getByLabel('How much do you owe?', { exact: true }).fill('1850');

  await page.getByLabel('Annual rate (%)', { exact: true }).fill('18');

  await page.getByLabel('Minimum monthly payment', { exact: true }).fill('95');

  await page.getByLabel('Payment day of month', { exact: true }).fill('15');

  await page.getByLabel('Statement cut day of month', { exact: true }).fill('6');

  await page.getByRole('button', { name: 'Add account', exact: true }).click();

  await page.getByRole('dialog').getByRole('button', { name: 'Add account', exact: true }).click();

  await expect(page.locator('app-personal-accounts').getByRole('status')).toHaveText('Account added.');

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  await personalTopic(page, 'debts');

  await debtLink(page).click();

  await expect(page).toHaveURL(/\/personal\/debts\/detail#[a-f0-9-]+$/);

  const detail = new URL(page.url());
  const reference = detail.hash.slice(1);

  expect(reference).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);

  return { owner, detail, reference };
}

async function makeReminderReviewable(owner: string, reference: string) {
  const database = await isolatedPool();

  try {
    const result = await database.query(
      `UPDATE notification_payment_reminders SET claimed_at = now()
       WHERE reference = $1 AND user_id = (SELECT id FROM auth_users WHERE email = $2)`,
      [reference, owner],
    );

    expect(result.rowCount).toBe(1);
  } finally {
    await database.end();
  }
}

test(
  'saves, changes, opens, postpones, marks paid and removes a payment reminder',
  { tag: ['@shell', '@personal'] },
  async ({ page, context, browserName }) => {
    // eslint-disable-next-line playwright/no-skipped-test -- The remaining reminder coverage runs in WebKit.
    test.skip(browserName !== 'chromium', 'Uses Chromium DevTools and system notifications');
    test.slow();

    await fakePush(context, 'default');

    const publicPage = await context.newPage();
    const publicUrl = surfacePath('site', '/en/');
    const { origin } = new URL(publicUrl);

    // Keep CDP attached outside the worker scope while the app windows close.
    await context.grantPermissions(['notifications'], { origin });

    await publicPage.goto(publicUrl);

    const cdp = await context.newCDPSession(publicPage);
    const workerScope = `${origin}/app/en/`;
    const push = await trackAppPush(cdp, workerScope);
    const appWorker = () => waitForAppWorker(context, `${workerScope}app-shell-worker.js`);
    const deliver = (reference: string) => push.deliver(JSON.stringify({ v: 1, kind: 'payment', reference }));
    const scopedWindows = async () => {
      const worker = await appWorker();

      return scopedWindowVisibility(worker);
    };
    const notifications = async () => {
      const worker = await appWorker();

      return systemNotifications(worker);
    };

    const { owner, reference, detail } = await createReminderDebt(page);
    const debts = new URL('personal/debts', workerScope).href;
    const debtsWithSelection = `${debts}${detail.hash}`;
    const reminderUrl = `${reminderApi}/${reference}`;
    const tag = `payment:${reference}`;
    const reminder = page.getByRole('region', { name: 'Reminder', exact: true });
    const add = reminder.getByRole('button', { name: 'Remind me about this payment' });
    const intro = reminder.getByText('We’ll remind you on this device so you don’t miss the payment.', { exact: true });
    const permissionHint = reminder.getByText('When you save, this device will ask to allow notifications.', {
      exact: true,
    });
    const day = reminder.getByLabel('Day', { exact: true });
    const save = reminder.getByRole('button', { name: 'Save reminder' });
    const cancel = reminder.getByRole('button', { name: 'Cancel', exact: true });
    const change = reminder.getByRole('button', { name: 'Change reminder', exact: true });
    const remove = reminder.getByRole('button', { name: 'Remove reminder', exact: true });

    await page.setViewportSize({ width: 320, height: 750 });

    await expect(intro).toBeVisible();

    await expect(reminder.getByRole('button', { name: 'Turn on notifications' })).toHaveCount(0);

    const plan = page.getByRole('link', { name: 'Build your payment plan' });

    await expect(plan).toBeVisible();

    const [planBounds, reminderBounds] = await Promise.all([plan.boundingBox(), reminder.boundingBox()]);

    expect(planBounds!.y).toBeLessThan(reminderBounds!.y);

    await add.click();

    await expect(day).toBeFocused();

    await expect(intro).toHaveCount(0);

    await expect(permissionHint).toBeVisible();

    const saveWidth = await save.evaluate((button) => getComputedStyle(button).width);

    await expect(cancel).toHaveCSS('width', saveWidth);

    await expect(reminder.getByLabel('Time', { exact: true })).toHaveValue('09:00');

    await expect(reminder.getByText(noticeText, { exact: true })).toBeVisible();

    const prompts = await page.evaluate(() => Number(localStorage.getItem('synthetic-push-prompts')));

    expect(prompts).toBe(0);

    await day.fill(scheduledDay);

    const [created] = await Promise.all([
      page.waitForResponse(
        (response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === reminderUrl,
      ),
      save.click(),
    ]);

    expect(created.ok()).toBe(true);
    expect(created.request().postDataJSON()).toEqual({
      localDate: scheduledDay,
      localTime: '09:00',
      repeat: 'monthly',
      timeZone: expect.any(String),
    });
    const promptsAfterSave = await page.evaluate(() => Number(localStorage.getItem('synthetic-push-prompts')));

    expect(promptsAfterSave).toBe(1);

    await change.click();

    await expect(permissionHint).toHaveCount(0);

    await reminder.getByLabel('Time', { exact: true }).fill('11:15');

    const [updated] = await Promise.all([
      page.waitForResponse(
        (response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === reminderUrl,
      ),
      save.click(),
    ]);

    expect(updated.ok()).toBe(true);
    expect(updated.request().postDataJSON()).toMatchObject({ localTime: '11:15' });

    await expect(change).toHaveText('Change');

    await expect(remove).toHaveText('Remove');

    await expect(reminder.getByText(/^Next reminder /)).toBeVisible();

    await expect(reminder.getByText('Every month on day 31')).toBeVisible();

    const [changeBox, removeBox] = await Promise.all([change.boundingBox(), remove.boundingBox()]);

    expect(changeBox?.height).toBeGreaterThanOrEqual(44);
    expect(removeBox?.height).toBeGreaterThanOrEqual(44);
    expect(changeBox?.y).toBe(removeBox?.y);

    await makeReminderReviewable(owner, reference);

    await page.getByRole('link', { name: 'Back to Debts' }).click();

    await expect(page).toHaveURL(debtsWithSelection);

    await page.locator('html').evaluate((html) => html.setAttribute('data-reminder-document', 'open'));

    await page.bringToFront();

    await expect.poll(() => push.registrationId()).not.toBe('');

    await expect.poll(scopedWindows).toEqual(['visible']);

    await deliver(reference);

    const inApp = page.locator('app-push-notice');
    const view = inApp.getByRole('link', { name: 'View', exact: true });

    await expect(inApp.getByText(noticeText, { exact: true })).toBeVisible();

    await expect(view).toHaveAttribute('href', `${detail.pathname}${detail.hash}`);

    const foregroundNotifications = await notifications();

    expect(foregroundNotifications).toEqual([]);

    await view.click();

    await expect(page).toHaveURL(detail.href);

    await expect(page.locator('html')).toHaveAttribute('data-reminder-document', 'open');

    await expect(page.getByRole('heading', { name: debtName, exact: true })).toBeVisible();

    const paid = reminder.getByRole('button', { name: 'I paid it' });
    const tomorrow = reminder.getByRole('button', { name: 'Remind me tomorrow' });

    await expect(paid).toBeVisible();

    const paidWidth = await paid.evaluate((button) => getComputedStyle(button).width);

    await expect(tomorrow).toHaveCSS('width', paidWidth);

    await tomorrow.click();

    await expect(reminder.getByText('Your reminder is set for tomorrow.')).toBeVisible();

    await expect(paid).toBeHidden();

    await makeReminderReviewable(owner, reference);

    await page.close();

    await expect.poll(scopedWindows).toEqual([]);

    await deliver(reference);

    await expect.poll(notifications).toEqual([{ title: 'Nive', body: noticeText }]);

    const reopened = await context.newPage();

    await reopened.setViewportSize({ width: 320, height: 750 });

    await reopened.goto(debts);

    await ensureAppWorkerControlsPage(reopened, 'en');

    await reopened.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(reopened).toHaveURL(debts);

    await expect(debtLink(reopened)).toBeVisible();

    await reopened.bringToFront();

    await expect.poll(scopedWindows).toEqual(['visible']);

    await reopened.locator('html').evaluate((html) => html.setAttribute('data-reminder-document', 'reopened'));

    const reopenedWorker = await appWorker();

    await clickSystemNotification(reopenedWorker, tag);

    await expect(reopened).toHaveURL(detail.href);

    await expect(reopened.locator('html')).toHaveAttribute('data-reminder-document', 'reopened');

    await expect.poll(notifications).toEqual([]);

    const reopenedReminder = reopened.getByRole('region', { name: 'Reminder', exact: true });

    await reopenedReminder.getByRole('button', { name: 'I paid it', exact: true }).click();

    await expect(reopenedReminder.getByText('We updated your reminder. No movement was recorded.')).toBeVisible();

    await expect(reopenedReminder.getByRole('link', { name: 'Record the payment' })).toHaveAttribute(
      'href',
      /\/personal\/movements\/add\/transfer$/,
    );

    await reopenedReminder.getByRole('button', { name: 'Remove reminder', exact: true }).click();

    await expect(reopenedReminder.getByRole('button', { name: 'Remind me about this payment' })).toBeVisible();

    await expect.poll(scopedWindows).toEqual(['visible']);

    const missing = randomUUID();

    await deliver(missing);

    const missingView = reopened.locator('app-push-notice').getByRole('link', { name: 'View', exact: true });

    await expect(missingView).toHaveAttribute('href', `${detail.pathname}#${missing}`);

    await missingView.click();

    await expect(reopened.getByRole('heading', { name: 'This item isn’t available.' })).toBeVisible();

    await cdp.detach();
  },
);

test(
  'shows Spanish payment reminder copy and does not prompt when permission is blocked',
  { tag: ['@shell', '@i18n'] },
  async ({ page, context }) => {
    test.slow();

    await fakePush(context, 'denied');

    const { detail } = await createReminderDebt(page);
    const target = new URL(detail.href);

    target.pathname = target.pathname.replace('/app/en/', '/app/es/');

    await page.goto(target.href);

    await ensureAppWorkerControlsPage(page, 'es');

    await page.getByLabel('Tu PIN', { exact: true }).fill(pin);

    await expect(page).toHaveURL(target.href);

    const reminder = page.getByRole('region', { name: 'Recordatorio', exact: true });

    await expect(reminder.getByText(/Tu navegador bloqueó los avisos de Nive/)).toBeVisible();

    await reminder.getByRole('button', { name: 'Recordarme este pago' }).click();

    await expect(reminder.getByText(/Tu navegador bloqueó los avisos de Nive/)).toBeVisible();

    await expect(reminder.getByText(/^Al guardar, .+ permiso para avisarte\.$/)).toHaveCount(0);

    await expect(reminder.getByText('Tienes un pago por revisar.', { exact: true })).toBeVisible();

    await expect(
      reminder.getByText(
        'Para avisarte, Nive guarda la fecha y la hora fuera de tu bóveda. El nombre y el monto se quedan dentro.',
      ),
    ).toBeVisible();

    await reminder.getByLabel('Día', { exact: true }).fill(scheduledDay);

    await reminder.getByRole('button', { name: 'Guardar recordatorio' }).click();

    await expect(reminder.getByRole('button', { name: 'Cambiar recordatorio', exact: true })).toHaveText('Cambiar');

    await expect(reminder.getByRole('button', { name: 'Quitar recordatorio', exact: true })).toHaveText('Quitar');

    await expect(reminder.getByRole('button', { name: 'Activar avisos', exact: true })).toHaveCount(0);

    const prompts = await page.evaluate(() => Number(localStorage.getItem('synthetic-push-prompts')));

    expect(prompts).toBe(0);
  },
);
