import { readMailCode } from '@visomi-stack/dev-testing';

import {
  authClientHeaders,
  expect,
  expectLockedHome,
  passwordStart,
  saveRecoveryWords,
  signup,
  startVaultRecovery,
  test,
  waitForRequestWindow,
} from './support/fixtures';

test(
  'verifies new recovery words before retiring only the selected backup',
  { tag: '@recovery' },
  async ({ page, browser }, info) => {
    test.slow();

    const email = await signup(page);

    await page.goto('/app/en/vault');

    await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

    await page.getByRole('button', { name: /^Use a PIN$/ }).click();

    await page.getByLabel('Your PIN', { exact: true }).fill('048261');

    await page.getByLabel('Repeat your PIN', { exact: true }).fill('048261');

    await page.getByRole('button', { name: 'Create PIN', exact: true }).click();

    const originalWords = await saveRecoveryWords(page);
    const workspace = page.url();

    await waitForRequestWindow();

    await page.getByRole('link', { name: 'Your 12 words', exact: true }).click();

    const access = page.getByRole('main');
    const backups = access.getByRole('button', { name: /^12 saved words .+ Replace$/ });

    await expect(backups).toHaveCount(1);

    const originalIdentity = await backups
      .locator('time')
      .getAttribute('id')
      .then((id) => id?.replace('vault-member-', ''));
    const transitions: string[] = [];
    const revoked: string[] = [];
    let reconciled = false;
    let lostResponse = false;

    await page.route('**/devices/replace-recovery', async (route) => {
      const response = await route.fetch();

      expect(response.status()).toBe(200);
      lostResponse = true;

      await route.abort();
    });

    page.on('request', (request) => {
      const route = /\/devices\/(approve|replace-recovery)$/.exec(new URL(request.url()).pathname)?.[1];

      if (route && request.method() === 'POST') {
        transitions.push(route);
      }

      if (route === 'replace-recovery') {
        revoked.push(...request.postDataJSON().revoke.payload.change.deviceIds);
      }

      if (lostResponse && request.method() === 'GET' && new URL(request.url()).pathname.endsWith('/devices')) {
        reconciled = true;
      }
    });

    await waitForRequestWindow(25);

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    await backups.click();

    await access.getByLabel('Your PIN', { exact: true }).fill('048261');

    await access.getByRole('button', { name: 'Set up 12 new words', exact: true }).click();

    await expect(page.locator('[data-vault-recovery-words] li')).toHaveCount(12, { timeout: 20_000 });

    expect(transitions).toEqual([]);

    const newWords = await saveRecoveryWords(page);

    await expect(page.getByRole('status').filter({ hasText: 'Your new words are ready.' })).toBeVisible();

    expect(newWords === originalWords).toBe(false);
    expect(transitions).toEqual(['approve', 'replace-recovery']);
    expect(reconciled).toBe(true);
    expect(revoked).toEqual([originalIdentity]);

    await expect(backups).toHaveCount(1);

    await expect(access.locator(`[id="vault-member-${originalIdentity}"]`)).toHaveCount(0);

    const fresh = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const restore = await fresh.newPage();

      await restore.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      await passwordStart(restore, email);

      const code = await readMailCode(email);

      await restore.getByLabel('Verification code', { exact: true }).fill(code);

      await expectLockedHome(restore);

      await restore.goto(workspace);

      await restore.getByRole('link', { name: 'Link a device', exact: true }).click();

      await startVaultRecovery(restore);

      const words = restore.getByLabel('Your 12 words', { exact: true });
      const recover = restore.getByRole('button', { name: 'Recover with a PIN', exact: true });

      await restore.getByLabel('Your PIN', { exact: true }).fill('294618');

      await restore.getByLabel('Repeat your PIN', { exact: true }).fill('294618');

      await words.fill(originalWords);

      await recover.click();

      await expect(restore.getByText('These words don’t match.')).toBeVisible();

      const enteredWords = await words.inputValue();

      expect(enteredWords.length === 0).toBe(true);

      await restore.getByLabel('Your PIN', { exact: true }).fill('294618');

      await restore.getByLabel('Repeat your PIN', { exact: true }).fill('294618');

      await words.fill(newWords);

      await restore.getByRole('button', { name: 'Retry unfinished vaults', exact: true }).click();

      await expect(restore.getByRole('link', { name: 'View my Personal vault', exact: true })).toBeVisible({
        timeout: 20_000,
      });
    } finally {
      await fresh.close();
    }
  },
);
