import { setTimeout as delay } from 'node:timers/promises';

import { householdLedgerObjectId } from '@nive/household/access';
import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';
import { syncPushReceiptSchema, syncPushRequestSchema } from '@visomi-stack/shared-db';

import { expectStackedActions } from './action-layout';
import {
  authClientHeaders,
  expect,
  expectOneTimeCode,
  password,
  saveRecoveryWords,
  surfacePath,
  virtualPasskey,
  createAccountPasskey,
  waitForRequestWindow,
} from './fixtures';
import { vaultSync } from './ledger';
import { openMoreOptions, openOverviewShortcuts } from './more-options';
import { shortSignup, saveShortPlan, useDeferredRecoveryFixture } from './short-signup';

export const householdPin = '048261';

export const localPin = '063894';
// A connected vault checks every 30 seconds if it misses a realtime hint.
export const householdSync = { timeout: 45_000 };

export async function interruptHouseholdPublish(page: Page, save: () => Promise<void>) {
  const pushPath = '**/api/vault/**/sync/push';

  const notice = page.getByText('A Household upload is waiting to sync.', { exact: true });

  await page.route(pushPath, (route) => route.abort('failed'));

  const [request] = await Promise.all([page.waitForRequest(pushPath), save()]);
  const batch = syncPushRequestSchema.parse(request.postDataJSON());

  expect(batch.householdBlocks).toBe(true);
  expect(batch.writes.map(({ envelope }) => envelope.context.objectId)).toContain(householdLedgerObjectId);

  await expect(notice).toBeVisible();

  return async () => {
    await expect(notice).toBeVisible();

    const retry = page.getByRole('button', { name: 'Sync data again', exact: true });

    await expect(retry).toBeVisible(householdSync);

    const accepted = page.waitForResponse(
      (response) => response.ok() && response.url().endsWith('/sync/push'),
      householdSync,
    );

    await page.unroute(pushPath);

    await retry.click();

    const response = await accepted;
    const body: unknown = await response.json();
    const receipt = syncPushReceiptSchema.parse(body);

    expect(response.request().postData() === request.postData()).toBe(true);
    expect(receipt.cursor).toBe(batch.head.cursor + batch.writes.length);

    await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

    await expect(notice).toBeHidden();
  };
}

export async function openHouseholdPollingWindow(page: Page) {
  const refreshed = Promise.all([
    page.waitForResponse(
      (response) => response.ok() && new URL(response.url()).pathname === '/api/vault/pairing-requests',
      householdSync,
    ),
    page.waitForResponse((response) => response.ok() && response.url().endsWith('/sync/pull'), householdSync),
  ]);

  // Wake both watchers and settle opening IO before counting requests in the paused navigation window.
  await Promise.all([
    refreshed,
    page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))),
  ]);

  await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

  const pauseAt = await page.evaluate(() => Date.now() + 1000);

  await page.clock.pauseAt(pauseAt);

  let remaining = 8000;
  const run = async (action: () => Promise<void>): Promise<void> => {
    let finished = false;
    const result = action().finally(() => {
      finished = true;
    });
    const render = async () => {
      // Let the router render without letting wall time run the next periodic check during navigation.
      while (!finished && remaining > 0) {
        remaining -= 8;

        await delay(16);

        await page.clock.runFor(8);
      }

      if (!finished) {
        throw new Error('Household navigation did not finish before the next vault check');
      }
    };

    await Promise.all([result, render()]);
  };

  return run;
}

export async function householdSettings(page: Page, section: 'Household members' | 'Invitations' | 'Household backup') {
  if (new URL(page.url()).pathname.endsWith('/household')) {
    const overviewMenu = await openOverviewShortcuts(page, 'household');

    await overviewMenu.getByRole('link', { name: 'Settings', exact: true }).click();
  } else {
    await page.getByRole('link', { name: 'Household settings', exact: true }).click();
  }

  await page.getByRole('link', { name: section, exact: true }).click();
}

export async function householdHome(page: Page) {
  await page
    .getByRole('navigation', { name: 'Primary navigation' })
    .getByRole('link', { name: 'Household', exact: true })
    .click();
}

export async function openHousehold(page: Page, pin: string) {
  const unlock = page.getByLabel('Your PIN', { exact: true }).and(page.locator('input:enabled'));
  const heading = page.locator('#household-view, #household-recovery-heading');

  // The Personal PIN may open Household while its PIN field is on screen.
  await unlock
    .or(heading)
    .filter({ visible: true })
    .first()
    .evaluate(
      (target, value) => {
        if (!(target instanceof HTMLInputElement) || !target.isConnected || target.disabled) {
          return;
        }

        target.value = value;
        target.dispatchEvent(new Event('input', { bubbles: true }));
      },
      pin,
      householdSync,
    );

  await expect(heading).toBeVisible(householdSync);

  await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);
}

export async function addExpense(page: Page, description: string, participant?: string) {
  if (!new URL(page.url()).pathname.endsWith('/household')) {
    await householdHome(page);
  }

  const add = page.getByRole('link', { name: 'Add expense', exact: true });

  await expect(add).toBeEnabled(householdSync);

  await add.click();

  if (participant) {
    await page.getByLabel('Paid by').selectOption({ label: participant });
  }

  await page.getByLabel('Amount', { exact: true }).fill('8.50');

  await page.getByLabel('Description', { exact: true }).fill(description);

  const save = page.getByRole('button', { name: 'Save transaction' });

  await expect(save).toBeEnabled(householdSync);

  await save.click();

  // The expense can render from the local outbox before this save finishes.
  await expect(save).toBeHidden(householdSync);

  await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

  await expect(page.getByText(description)).toBeVisible();

  await page.getByRole('main').getByRole('link', { name: 'Household', exact: true }).click();

  await expect(page.getByText(description)).toBeVisible();
}

export async function joinHousehold(
  owner: Page,
  recipient: Page,
  email: string,
  name: string,
  beforeAccept?: (recipient: Page, url: string) => Promise<void>,
) {
  await householdSettings(owner, 'Invitations');

  await waitForRequestWindow(25);

  await owner.getByLabel('Invitee email address').fill(email);

  await owner.getByLabel('Invitee display name').fill(name);

  await owner.getByRole('button', { name: 'Create invitation' }).click();

  const url = await owner.getByLabel('Invitation link').inputValue();

  await owner.getByRole('button', { name: 'Close invitation link' }).click();

  await recipient.goto(url);

  await recipient.getByText('What will I be able to see?', { exact: true }).click();

  await expect(recipient.getByText(/see the household’s full transaction history/)).toBeVisible(householdSync);

  await expect(recipient.locator('#household-view')).toHaveCount(0);

  await beforeAccept?.(recipient, url);

  await recipient.getByRole('button', { name: 'Accept invitation' }).click();

  await recipient.getByRole('button', { name: 'Use a PIN' }).click();

  await recipient.getByLabel('Household PIN', { exact: true }).fill(localPin);

  await recipient.getByLabel('Repeat your Household PIN', { exact: true }).fill(localPin);

  await recipient.getByRole('button', { name: 'Set PIN and request approval' }).click();

  const code = recipient.getByTestId('household-pairing-code');

  await expect(code).toHaveText(/^\d{4} \d{4}$/, { timeout: 20_000 });

  await owner.getByRole('button', { name: 'Refresh' }).click();

  await owner
    .getByRole('listitem')
    .filter({ hasText: name })
    .getByRole('button', { name: 'Review and approve' })
    .click();

  const expectedCode = await code.innerText();

  const pairing = owner.getByLabel('Pairing code');

  await expectOneTimeCode(pairing);

  await pairing.fill(`${expectedCode.slice(0, 4)} - ${expectedCode.slice(4)}`);

  await owner
    .getByRole('region', { name: `Approve ${name}’s device` })
    .getByLabel('Household PIN')
    .fill(householdPin);

  await owner.getByRole('button', { name: 'Approve device' }).click();

  await expect(owner.getByText(`Done. Ask ${name} to tap “Finish joining.”`, { exact: true })).toBeVisible({
    timeout: 35_000,
  });

  await recipient.getByRole('button', { name: 'Finish joining' }).click();

  await openHousehold(recipient, localPin);

  await householdHome(owner);
}

export async function createHousehold(owner: Page, names?: { name: string; owner: string }) {
  await owner.getByRole('button', { name: 'Create Household' }).click();

  await owner.getByRole('button', { name: /^Use a PIN$/ }).click();

  await owner.getByLabel('Your PIN', { exact: true }).fill(householdPin);

  await owner.getByLabel('Repeat your PIN', { exact: true }).fill(householdPin);

  await owner.getByRole('button', { name: 'Create PIN' }).click();

  if (names) {
    await owner.getByLabel('Household name', { exact: true }).fill(names.name);
  }

  await owner.getByLabel('Your name', { exact: true }).fill(names?.owner ?? 'Synthetic owner');

  await owner.getByLabel('Currency').selectOption('MXN');

  await owner.getByRole('button', { name: 'Create my Household' }).click();

  await expect(owner.locator('#household-view')).toBeVisible();

  await expect(vaultSync(owner)).toHaveText('Your data is synced');
}

export async function removeHouseholdMember(owner: Page, name: string) {
  await householdSettings(owner, 'Household members');

  const row = owner.getByRole('listitem').filter({ hasText: name }).filter({ hasText: 'Member' });

  const memberOptions = await openMoreOptions(owner);

  await memberOptions.getByRole('group', { name, exact: true }).getByRole('button', { name: 'Remove member' }).click();

  await expect(owner.getByText(/keep copies of what they already received/)).toBeVisible();

  await owner.getByRole('button', { name: 'Remove from Household' }).click();

  await expect(row).toHaveCount(0, householdSync);

  await owner.getByRole('link', { name: 'Household settings', exact: true }).click(householdSync);

  await expect(owner.getByRole('heading', { name: 'Household settings', exact: true })).toBeVisible();

  await owner.getByRole('link', { name: 'Household backup', exact: true }).click(householdSync);

  await expect(owner.getByRole('heading', { name: 'Household backup' })).toBeVisible();

  const main = owner.getByRole('main');

  await main.getByRole('link', { name: 'Household settings', exact: true }).click(householdSync);

  await main.getByRole('link', { name: 'Household', exact: true }).click(householdSync);

  await expect(owner).toHaveURL((url) => /\/household$/.test(url.pathname));
}

export async function confirmHouseholdAccount(page: Page, email: string, returnTo: string) {
  const previous = await readMailCode(email);

  await page.goto(surfacePath('auth', `/en/auth/reauthenticate?returnTo=${encodeURIComponent(returnTo)}`));

  await page.getByLabel('Current password', { exact: true }).fill(password);

  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  await expect
    .poll(async () => {
      const latest = await readMailCode(email);

      return latest !== previous;
    })
    .toBe(true);

  const code = await readMailCode(email);

  await page.getByLabel('Verification code', { exact: true }).fill(code);

  // Vault discovery can replace Home as soon as the return document hydrates.
  await Promise.all([
    page.waitForURL(surfacePath('vault', `/en${returnTo}`), { waitUntil: 'commit' }),
    page.getByRole('button', { name: 'Verify', exact: true }).click(),
  ]);
}

export async function finishColdHouseholdBackup(page: Page, method: 'pin' | 'passkey') {
  await useDeferredRecoveryFixture(page);

  const journey = await shortSignup(page, 'pin', 'en', false);

  await saveShortPlan(page, journey);

  await confirmHouseholdAccount(page, journey.email, '/home');

  await expect(page).toHaveURL(surfacePath('vault', '/en/home'));

  const keys = await householdAuthenticator(page, method);

  if (keys) {
    await createAccountPasskey(page, journey.email, '/home');
  }

  await page.goto(surfacePath('vault', '/en/household'));

  await page.context().setExtraHTTPHeaders(authClientHeaders());

  await createHouseholdForMethod(page, method);

  await waitForRequestWindow(30);

  // Start a new document and unlock only Personal. Household remains cold.
  await page.goto(surfacePath('vault', '/en/vault?open=personal'));

  const personalPin = page.getByLabel('Your PIN', { exact: true });

  await expect(personalPin).toBeVisible(householdSync);

  await personalPin.fill(householdPin);

  await expect(page.getByRole('link', { name: 'Open personal finances', exact: true })).toBeVisible(householdSync);

  await page.getByRole('link', { name: 'Home', exact: true }).click();

  await page.getByRole('button', { name: 'Add expense', exact: true }).click();

  await page.getByLabel('Amount', { exact: true }).fill('85');

  await page.getByRole('button', { name: 'Save expense', exact: true }).click();

  await page.getByRole('button', { name: 'View my words', exact: true }).click();

  await page.getByLabel('Your PIN', { exact: true }).fill(householdPin);

  await page.getByRole('button', { name: 'View my words', exact: true }).click();

  await saveRecoveryWords(page);

  await expect(page.getByRole('heading', { name: 'Finish your Household backup', exact: true })).toBeVisible();

  await unlockHouseholdForBackup(page, method);

  await expect(page.getByText('Your Personal and Household backups are ready.', { exact: true })).toBeVisible(
    householdSync,
  );

  if (keys) {
    await expect(keys.credentialIds()).resolves.toHaveLength(1);
  }
}

async function unlockHouseholdForBackup(page: Page, method: 'pin' | 'passkey') {
  if (method === 'pin') {
    await page.getByLabel('Household PIN', { exact: true }).fill(householdPin);
  }

  await page.getByRole('button', { name: 'Unlock Household', exact: true }).click();
}

async function createPasskeyHousehold(page: Page) {
  await page.getByRole('button', { name: 'Create Household', exact: true }).click();

  await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();

  await page.getByLabel('Your name').fill('Synthetic owner');

  await page.getByLabel('Currency').selectOption('MXN');

  await page.getByRole('button', { name: 'Create my Household', exact: true }).click();

  await expect(page.locator('#household-view')).toBeVisible();

  await expect(vaultSync(page)).toHaveText('Your data is synced');
}

function householdAuthenticator(page: Page, method: 'pin' | 'passkey') {
  return method === 'passkey' ? virtualPasskey(page) : undefined;
}

function createHouseholdForMethod(page: Page, method: 'pin' | 'passkey') {
  return method === 'pin' ? createHousehold(page) : createPasskeyHousehold(page);
}

export async function openHouseholdDeletion(page: Page): Promise<void> {
  const options = await openMoreOptions(page);

  await options.getByRole('link', { name: 'Delete Household', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Delete this household?', level: 1 })).toBeVisible();

  await expect(page.getByText(/Copies already saved on devices may remain/)).toBeVisible();

  await expectStackedActions([
    page.getByRole('button', { name: 'Delete Household', exact: true }),
    page.getByRole('button', { name: 'Cancel', exact: true }),
  ]);
}
