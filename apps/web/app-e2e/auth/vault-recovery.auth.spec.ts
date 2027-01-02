import { readMailCode } from '@visomi-stack/dev-testing';

import { expectLedgerAccount } from './support/ledger';
import {
  completeAuthRequest,
  chooseRecoveryPin,
  authClientHeaders,
  expect,
  expectLockedHome,
  passwordStart,
  startVaultRecovery,
  signup,
  test,
  waitForRequestWindow,
  vaultUnlockUrl,
} from './support/fixtures';
import { confirmPin, directory, localPin, makeVault, pin } from './support/vault-recovery';

test(
  'recovers with the original profile gone and deletes only the selected vault',
  { tag: '@recovery' },
  async ({ page, browser }, info) => {
    // Provisioning and restoration are separated by a real account-window boundary.
    test.slow();

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    const email = await signup(page);
    const first = await makeVault(page, 'Set up my vault', 'Synthetic first vault note');
    const other = await makeVault(page, 'Create another vault');
    const firstId = new URL(first.url).searchParams.get('scopeId')!;
    const otherId = new URL(other.url).searchParams.get('scopeId')!;

    expect(firstId).not.toBe(otherId);

    // Closing the entire original browser context drops open keys, cookies and local storage.
    await page.context().close();

    const fresh = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const peer = await fresh.newPage();

      let sentPrivateMaterial = false;

      peer.on('request', (request) => {
        const body = request.postData();

        if (
          body &&
          (body.includes(first.passphrase) ||
            /visomi\.vault-recovery\.v[234]|"048261"|Synthetic first vault note|Synthetic independent note/.test(body))
        ) {
          sentPrivateMaterial = true;
        }
      });

      await passwordStart(peer, email);

      const code = await readMailCode(email);

      await completeAuthRequest(peer, 'password/verify', () =>
        peer.getByLabel('Verification code', { exact: true }).fill(code),
      );

      await expectLockedHome(peer);

      await waitForRequestWindow(30);

      await peer.goto(first.url);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await startVaultRecovery(peer);

      const words = peer.getByLabel('Your 12 words', { exact: true });
      const recover = peer.getByRole('button', { name: 'Recover with a PIN', exact: true });
      const retry = peer.getByRole('button', { name: 'Retry unfinished vaults', exact: true });

      await words.fill(other.passphrase);

      await chooseRecoveryPin(peer);

      await localPin(peer).fill(pin);

      await confirmPin(peer).fill(pin);

      await recover.click();

      await expect(peer.getByRole('status').filter({ hasText: 'These words don’t match.' })).toBeVisible();

      await expect
        .poll(async () => {
          const value = await words.inputValue();

          return value.length;
        })
        .toBe(0);

      await words.fill(first.passphrase);

      // The server commits the approval, but the recipient never gets its reply.
      let approvalInterrupted!: () => void;
      let interruptionFailed!: (error: unknown) => void;
      const interrupted = new Promise<void>((resolve, reject) => {
        approvalInterrupted = resolve;
        interruptionFailed = reject;
      });

      await peer.route(
        `**/scopes/${firstId}/domains/private-resources/devices/approve`,
        async (route) => {
          try {
            const committed = await route.fetch();

            expect(committed.ok()).toBe(true);

            await route.abort('failed');

            approvalInterrupted();
          } catch (error) {
            interruptionFailed(error);
          }
        },
        { times: 1 },
      );

      await localPin(peer).fill(pin);

      await confirmPin(peer).fill(pin);

      await Promise.all([interrupted, retry.click()]);

      await expect(peer.getByRole('status').filter({ hasText: 'Try again later.' })).toBeVisible({
        timeout: 30_000,
      });

      await expect
        .poll(async () => {
          const value = await words.inputValue();

          return value.length;
        })
        .toBe(0);

      await words.fill(first.passphrase);

      await localPin(peer).fill('371054');

      await confirmPin(peer).fill('371054');

      await retry.click();

      await expect(
        peer.getByRole('status').filter({
          hasText: 'We couldn’t verify the key on this device. Enter the PIN from your previous attempt.',
        }),
      ).toBeVisible({ timeout: 30_000 });

      const prematureOpen = peer.getByRole('link', { name: /^(Unlock your vault|View my Personal vault)$/ });

      await expect(prematureOpen).toHaveCount(0, { timeout: 30_000 });

      await waitForRequestWindow(28);

      await test.step('Retry committed recovery and read the restored ledger', async () => {
        await words.fill(first.passphrase);

        await localPin(peer).fill(pin);

        await confirmPin(peer).fill(pin);

        await retry.click();

        const open = peer.getByRole('link', { name: 'View my Personal vault', exact: true });

        await expect(open).toBeVisible({ timeout: 30_000 });

        await open.click({ timeout: 10_000 });

        await expectLedgerAccount(peer, 'Synthetic first vault note');
      });

      await peer.reload();

      await expect(peer).toHaveURL(vaultUnlockUrl(first.url));

      await localPin(peer).fill(pin);

      await expectLedgerAccount(peer, 'Synthetic first vault note', { timeout: 20_000 });

      await peer.goto(directory);

      const otherRow = peer.locator(`[data-vault-workspace="${otherId}"]`);

      await expect(otherRow.getByRole('button', { name: /^Personal vault/ })).toBeVisible();

      await expect(otherRow.getByText(otherId, { exact: false })).toHaveCount(0);

      const chooseDeletion = async () => {
        await peer.getByRole('link', { name: 'Delete vault', exact: true }).click();

        await otherRow.getByRole('link', { name: /^Personal vault/ }).click();

        const destination = new URL(peer.url());

        expect(destination.pathname).toBe('/app/en/vault/delete');
        expect(destination.search).toBe('');
        expect(destination.hash.endsWith(otherId)).toBe(true);

        await expect(peer.getByRole('heading', { name: 'Delete this vault?', exact: true })).toBeVisible();
      };

      await waitForRequestWindow();

      await chooseDeletion();

      await peer.getByRole('button', { name: 'Cancel', exact: true }).click();

      await expect(otherRow.getByRole('button', { name: /^Personal vault/ })).toBeVisible();

      await chooseDeletion();

      const [deleted] = await Promise.all([
        peer.waitForResponse(
          (response) => response.request().method() === 'DELETE' && response.url().endsWith(`/${otherId}`),
        ),
        peer.getByRole('button', { name: 'Permanently delete this vault', exact: true }).click(),
      ]);

      expect(deleted.ok()).toBe(true);

      await expect(peer).toHaveURL(directory);

      await expect(otherRow).toHaveCount(0);

      await peer
        .locator(`[data-vault-workspace="${firstId}"]`)
        .getByRole('button', { name: /^Personal vault/ })
        .click();

      await expect(peer).toHaveURL(vaultUnlockUrl(first.url));

      await localPin(peer).fill(pin);

      await expectLedgerAccount(peer, 'Synthetic first vault note', { timeout: 20_000 });

      expect(sentPrivateMaterial).toBe(false);
    } finally {
      await fresh.close();
    }
  },
);
