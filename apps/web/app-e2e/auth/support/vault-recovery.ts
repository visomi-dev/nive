import type { Page } from '@playwright/test';

import { publishLedgerAccount } from './ledger';
import { expect, saveRecoveryWords } from './fixtures';

export const directory = '/app/en/vault';
export const pin = '048261';
export const localPin = (page: Page) => page.getByLabel('Your PIN', { exact: true });
export const confirmPin = (page: Page) => page.getByLabel('Repeat your PIN', { exact: true });

export async function holdRotationKeyWrite(page: Page) {
  await page.evaluate(() => {
    const add = IDBObjectStore.prototype.add;

    IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<typeof add>) {
      const request = add.apply(this, args);

      if (this.name === 'keys') {
        IDBObjectStore.prototype.add = add;

        const transaction = this.transaction;
        const complete = transaction.oncomplete;

        transaction.oncomplete = (event) => {
          // The real transaction committed. Hold its notification to the tab's vault.
          window.addEventListener('test-complete-rotation-key-write', () => complete?.call(transaction, event), {
            once: true,
          });
          document.documentElement.dataset['rotationKeyStored'] = 'true';
        };
      }

      return request;
    };
  });
}

export async function selectRecover(peer: Page, phrase: string, peerPin: string) {
  await peer.getByLabel('Your 12 words', { exact: true }).fill(phrase);

  await localPin(peer).fill(peerPin);

  await confirmPin(peer).fill(peerPin);

  await peer.getByRole('button', { name: 'Recover with a PIN', exact: true }).click();
}

export async function beginVault(page: Page, label: string) {
  await page.goto(directory);

  await page.getByRole('button', { name: label, exact: true }).click();

  await page.getByRole('button', { name: /^Use a PIN$/ }).click();

  await localPin(page).fill(pin);

  await confirmPin(page).fill(pin);

  await page.getByRole('button', { name: 'Create PIN', exact: true }).click();

  await page.getByRole('heading', { name: 'Save your 12 words', exact: true }).waitFor();

  await expect(page.getByRole('button', { name: 'Confirm vault backup', exact: true })).toBeDisabled();
}

export async function makeVault(page: Page, label: string, account?: string) {
  await beginVault(page, label);

  const passphrase = await saveRecoveryWords(page);

  await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

  if (account) {
    await publishLedgerAccount(page, account);
  }

  await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

  return { url: page.url(), passphrase };
}
