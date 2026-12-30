import type { Page } from '@playwright/test';

import { button, enterEmail, enterSignup, finishPrfSignup, verifyEmail } from './combined-passkey';
import { expect } from './fixtures';
import { householdHome, householdSync } from './household';
import { vaultSync } from './ledger';
import { completeShortPin, confirmShortBackup } from './short-signup';

export const personalPrf = 'nive.vault.prf.personal.v1';
export const householdPrf = 'nive.vault.prf.household.v1';

export async function observePrfRequests(page: Page, omit?: 'personal' | 'second') {
  const requests: string[][] = [];

  await page.exposeFunction('recordVaultPrfInputs', (inputs: string[]) => requests.push(inputs));

  await page.addInitScript(
    ({ omittedUse }) => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      const decoder = new TextDecoder();

      navigator.credentials.get = async (options) => {
        const evaluation = options?.publicKey?.extensions?.prf?.eval;
        const record = (window as unknown as Window & { recordVaultPrfInputs: (inputs: string[]) => Promise<void> })
          .recordVaultPrfInputs;

        if (options?.publicKey) {
          await record(
            [evaluation?.first, evaluation?.second].flatMap((input) => (input ? [decoder.decode(input)] : [])),
          );
        }

        const candidate = await get(options);
        const credential = candidate as PublicKeyCredential | null;

        if (omittedUse && credential && evaluation?.second) {
          const first = decoder.decode(evaluation.first) === `nive.vault.prf.${omittedUse}.v1`;
          const read = credential.getClientExtensionResults.bind(credential);

          credential.getClientExtensionResults = () => {
            const extensions = read();
            const results = extensions.prf?.results;

            const output = first ? results?.first : results?.second;

            if (output && results) {
              if (ArrayBuffer.isView(output)) {
                new Uint8Array(output.buffer, output.byteOffset, output.byteLength).fill(0);
              } else {
                new Uint8Array(output).fill(0);
              }

              if (first) {
                results.first = new ArrayBuffer(0);
              } else {
                delete results.second;
              }
            }

            return extensions;
          };
        }

        return credential;
      };
    },
    { omittedUse: omit },
  );

  return requests;
}

export async function signup(page: Page, email: string, prf: 'normal' | 'assertion-only' | 'none' = 'normal') {
  await enterSignup(page);

  if (prf === 'assertion-only') {
    await page.evaluate(() => {
      const create = navigator.credentials.create.bind(navigator.credentials);

      navigator.credentials.create = async (options) => {
        const created = await create(options);
        const credential = created as PublicKeyCredential | null;

        if (credential) {
          // Chromium still creates and asserts the real credential.
          credential.getClientExtensionResults = () => ({ prf: { enabled: true } });
        }

        return credential;
      };
    });
  }

  await enterEmail(page, email);

  await verifyEmail(page, email);

  if (prf === 'none') {
    await button(page, 'Use the same passkey').click();

    await expect(page.getByText('Use your passkey to sign in and a PIN to unlock your vault.')).toBeVisible();

    await button(page, 'Use a PIN').click();

    await completeShortPin(page, 'en');
  } else {
    if (prf === 'assertion-only') {
      await expect(button(page, 'Use the same passkey')).toBeVisible();
    }

    await finishPrfSignup(page);
  }

  await button(page, 'See my plan').click();

  if (prf !== 'none') {
    await confirmShortBackup(page, 'en');
  }

  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible(householdSync);
}

export async function createPasskeyHousehold(page: Page, name = 'Synthetic owner') {
  await householdHome(page);

  await button(page, 'Create Household').click();

  await button(page, 'Use fingerprint or face').click();

  await page.getByLabel('Your name', { exact: true }).fill(name);

  await page.getByLabel('Currency').selectOption('MXN');

  await button(page, 'Create my Household').click();

  await expectHousehold(page);
}

export async function expectHousehold(page: Page) {
  await expect(page.locator('#household-view')).toBeVisible(householdSync);

  // Repeated visits can reach the account's per-minute request limit. Sync resumes when that minute ends.
  await expect(vaultSync(page)).toHaveText('Your data is synced', { timeout: 75_000 });
}
