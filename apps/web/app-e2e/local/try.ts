import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { Page } from '@playwright/test';

import { authClientHeaders, expect, password, surfacePath, test, waitForRequestWindow } from '../auth/support/fixtures';
import {
  addExpense,
  confirmHouseholdAccount,
  createHousehold,
  householdHome,
  householdPin,
  householdSettings,
  householdSync,
  joinHousehold,
} from '../auth/support/household';
import { vaultSync } from '../auth/support/ledger';
import { confirmShortBackup, enterShortPin, saveShortPlan, shortSignup } from '../auth/support/short-signup';
import { heading } from '../auth/support/welcome';

const say = (text: string) => process.stdout.write(`${text}\n`);

const expenses = [
  { amount: '640', note: 'Súper' },
  { amount: '180', note: 'Gasolina' },
  { amount: '95', note: 'Café' },
];

async function signUp(page: Page) {
  let words: string[] = [];
  const journey = await shortSignup(page, 'pin', 'es', false, async (owner, locale) => {
    await enterShortPin(owner, locale);

    const list = owner.locator('[data-vault-recovery-words] li');

    await expect(list).toHaveCount(12, { timeout: 20_000 });

    const texts = await list.allInnerTexts();

    words = texts.map((word) => word.replace(/^[\d.\s]+/, ''));

    await confirmShortBackup(owner, locale);

    await expect(heading(owner, 'Tu plan')).toBeFocused();
  });

  await saveShortPlan(page, journey);

  return { email: journey.email, words: words.join(' ') };
}

async function addDailyExpenses(page: Page) {
  for (const { amount, note } of expenses) {
    await page.getByRole('button', { name: 'Agregar gasto', exact: true }).click();

    await page.getByLabel('Monto', { exact: true }).fill(amount);

    await page.locator('#quick-note').fill(note);

    await page.getByRole('button', { name: 'Guardar gasto', exact: true }).click();

    await expect(page.getByRole('status').filter({ hasText: 'Gasto guardado.' })).toBeAttached();
  }

  await expect(vaultSync(page)).toHaveText('Tus datos están sincronizados', householdSync);
}

/** Let the same 12 words open Personal and Household in another browser. */
async function backUpHousehold(page: Page, words: string) {
  await householdSettings(page, 'Household backup');

  await page.getByRole('button', { name: 'Set up household backup', exact: true }).click();

  await page.getByLabel('Your 12 words', { exact: true }).fill(words);

  await page.getByLabel('Household PIN', { exact: true }).fill(householdPin);

  await page.getByRole('button', { name: 'Set up backup', exact: true }).click();

  await expect(page.getByRole('button', { name: 'Replace this backup', exact: true })).toBeVisible(householdSync);

  await householdHome(page);
}

/** Print each code the local mailbox receives, because no message leaves this computer. */
async function relayMail(): Promise<never> {
  const mailbox = join(process.env['E2E_TELEMETRY_DIR']!, 'mailbox.jsonl');
  const current = await readFile(mailbox, 'utf8');
  let read = current.split('\n').length - 1;

  for (;;) {
    await delay(1000);

    const contents = await readFile(mailbox, 'utf8');
    const messages = contents.split('\n').slice(0, -1);

    for (const line of messages.slice(read)) {
      const { to, raw } = JSON.parse(line) as { to: string; raw: string };

      say(`Mail for ${to}: ${/\b\d{6}\b/.exec(raw)?.[0] ?? 'no code'}`);
    }

    read = messages.length;
  }
}

test('prepares a local Nive', async ({ page, browser }) => {
  say('Preparing a synthetic account. This takes about three minutes.');

  const owner = await signUp(page);

  // The printed words are the way in, so stop here if any is missing.
  expect(owner.words.split(' ')).toHaveLength(12);

  await addDailyExpenses(page);

  const guest = await browser.newContext({
    baseURL: test.info().project.use.baseURL,
    extraHTTPHeaders: authClientHeaders(),
  });
  const member = await guest.newPage();
  const { email: memberEmail } = await signUp(member);

  await waitForRequestWindow();

  // The Household helpers use the English labels. The account keeps no language.
  // Saving its backup needs a recent sign-in.
  await confirmHouseholdAccount(page, owner.email, '/household');

  await createHousehold(page, { name: 'Casa', owner: 'Ana' });

  await waitForRequestWindow();

  await backUpHousehold(page, owner.words);

  await waitForRequestWindow();

  await joinHousehold(page, member, memberEmail, 'Luis');

  await waitForRequestWindow();

  await addExpense(page, 'Renta');

  await guest.close();

  // Leave the account's request budget to the person trying it.
  await page.close();

  const site = surfacePath('site', '/es/');

  say(`
Nive is ready: ${site}

  App:       ${surfacePath('vault', '/es/home')}
  Email:     ${owner.email}
  Password:  ${password}
  Words:     ${owner.words}

Choose "Entrar con contraseña". The code sent by email appears below.
Then choose "Usa tus 12 palabras", "Usar un PIN" and any new PIN.
You can also create an account with any @example.test address.
Remote computer: ssh -N -L ${new URL(site).port}:127.0.0.1:${new URL(site).port} <host>
Press Ctrl+C to stop Nive and delete its data.
`);

  await relayMail();
});
