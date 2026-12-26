import type { Page, Request } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expectActionAligned } from './support/action-layout';
import { expectLedgerAccount, openPersonal, publishLedgerAccount } from './support/ledger';
import {
  authClientHeaders,
  expect,
  expectLockedHome,
  expectOneTimeCode,
  test,
  signup,
  passwordStart,
  requestPairingWithPin,
  vaultUnlockUrl,
  expireVaultPairing,
  virtualPasskey,
  saveRecoveryWords,
  observeBrowserActivities,
  addSignInPasskey,
  enrollVaultPasskey,
  waitForRequestWindow,
} from './support/fixtures';

const reviewNotice = (page: Page, url: URL) =>
  page
    .getByRole('link', { name: 'Review request', exact: true })
    .and(page.locator(`[href="${url.pathname}${url.search}"]`));

async function selectPairingPin(page: Page) {
  const localPin = page.getByLabel('Your PIN', { exact: true });
  const requestWithPasskey = page.getByRole('button', { name: 'Request to link with a passkey', exact: true });

  // The passkey button is disabled while the browser's capability check is pending.
  await expect(localPin.or(requestWithPasskey)).toBeEnabled();

  const alternative = page.getByRole('button', { name: 'Use a PIN', exact: true });
  const visible = await alternative.isVisible();

  if (visible) {
    await alternative.click();
  }
}

function containsPrivateMaterial(request: Request, note: string, approverPin: string, recipientPin: string) {
  const body = request.postData() ?? '';

  return (
    request.url().includes('/api/vault/') &&
    (body.includes(note) ||
      body.includes(JSON.stringify(approverPin)) ||
      body.includes(JSON.stringify(recipientPin)) ||
      /"(?:pin|prf|methodId|secret|material|pairingCode|code)"\s*:/.test(body))
  );
}

test(
  'pairs two PIN-only devices with a new 8-digit code after a wrong attempt',
  { tag: '@pairing' },
  async ({ page, context, browser }, info) => {
    test.slow();

    await context.setExtraHTTPHeaders(authClientHeaders());

    const approverPin = '048261';
    const recipientPin = '208146';
    const note = 'Synthetic note shared between two PIN-only devices';
    let sentPrivateMaterial = false;
    const observe = (request: Request) => {
      sentPrivateMaterial ||= containsPrivateMaterial(request, note, approverPin, recipientPin);
    };

    page.on('request', observe);
    const email = await signup(page);

    await page.goto('/en/vault');

    await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

    await page.getByRole('button', { name: /^Use a PIN$/ }).click();

    await page.getByLabel('Your PIN', { exact: true }).fill(approverPin);

    await page.getByLabel('Repeat your PIN', { exact: true }).fill(approverPin);

    await page.getByRole('button', { name: 'Create PIN', exact: true }).click();

    await saveRecoveryWords(page);

    const syncStatus = page.locator('app-vault-sync-indicator [data-sync-status]');

    await expect(syncStatus).toHaveText('Your data is synced');

    await publishLedgerAccount(page, note);

    await expect(syncStatus).toHaveText('Your data is synced');

    const workspace = page.url();

    await page.getByRole('link', { name: 'Link a device', exact: true }).click();

    const desktop = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const peer = await desktop.newPage();

      await peer.setViewportSize({ width: 390, height: 844 });

      peer.on('request', observe);

      await passwordStart(peer, email);

      const emailCode = await readMailCode(email);

      await peer.getByLabel('Verification code', { exact: true }).fill(emailCode);

      await expectLockedHome(peer);

      await peer.goto(workspace);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await selectPairingPin(peer);

      const localPin = peer.getByLabel('Your PIN', { exact: true });
      const displayedCode = peer.getByRole('status', { name: /^Pairing code, / });
      const reviewLink = peer.getByRole('link', { name: 'Review link for the other device', exact: true });
      const openNote = peer.getByRole('link', { name: 'Unlock your vault', exact: true });
      const requestPairing = async () => {
        await localPin.fill(recipientPin);

        await peer.getByLabel('Repeat your PIN', { exact: true }).fill(recipientPin);

        await requestPairingWithPin(peer);

        await expect(displayedCode).toHaveText(/^[0-9]{4} [0-9]{4}$/);

        const title = peer.getByRole('heading', { name: 'Link a device', exact: true, level: 1 });

        await expectActionAligned(title, reviewLink);

        await expectActionAligned(title, peer.getByRole('button', { name: 'Cancel pairing', exact: true }));

        const code = await displayedCode.innerText();
        const href = await reviewLink.getAttribute('href');
        const url = new URL(href!);

        await reviewNotice(page, url).click();

        await expect(page).toHaveURL(url.href);

        const warning = page.locator('app-pairing-request-details [appUI="alert"]');

        await expect(warning.locator('strong, p')).toHaveText([
          'Nive will never ask you for this code.',
          'Approve only if you just started this request.',
        ]);

        await expect(page.getByText('Requested at', { exact: true })).toBeVisible();

        await expect(warning).toHaveCSS('margin-top', '12px');

        return { code, url };
      };
      const approve = async (code: string) => {
        const input = page.getByLabel('Pairing code', { exact: true });

        await expectOneTimeCode(input);

        await input.fill(code.replace(' ', ' - '));

        await page.getByLabel('Your PIN', { exact: true }).fill(approverPin);

        await page.getByRole('button', { name: 'Approve this device', exact: true }).click();
      };

      await waitForRequestWindow(29);

      const first = await requestPairing();
      const wrongCode = String((Number(first.code[0]) + 1) % 10) + first.code.slice(1);

      await approve(wrongCode);

      const restart = peer.getByRole('button', { name: 'Start again', exact: true });

      // Allow the 30-second HTTP fallback if a realtime notification is missed.
      await expect(restart).toBeVisible({ timeout: 45_000 });

      await expect(displayedCode).toHaveCount(0);

      await expect(openNote).toHaveCount(0);

      await restart.click();

      await waitForRequestWindow(32);

      const retry = await requestPairing();

      expect(retry.url.searchParams.get('requestId')).not.toBe(first.url.searchParams.get('requestId'));

      await approve(retry.code);

      await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible({ timeout: 45_000 });

      await expect(openNote).toBeVisible({ timeout: 45_000 });

      await openNote.click();

      await expectLedgerAccount(peer, note);

      await peer.reload();

      await localPin.fill(recipientPin);

      await expectLedgerAccount(peer, note);

      expect(sentPrivateMaterial).toBe(false);
    } finally {
      await desktop.close();
    }
  },
);

test(
  'opens the backed note on an approved desktop with its own PIN and no passkey',
  { tag: '@pairing' },
  async ({ page, context, browser, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF for the approving device');
    test.slow();

    await context.setExtraHTTPHeaders(authClientHeaders());

    await virtualPasskey(page);

    const email = await signup(page);

    await addSignInPasskey(page);

    await page.goto('/en/vault');

    await page.getByRole('button', { name: 'Set up my vault' }).click();

    await page.getByRole('button', { name: 'Use fingerprint or face' }).click();

    await saveRecoveryWords(page);

    const note = 'Synthetic note from the first linked device';

    await publishLedgerAccount(page, note);

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

    const workspace = page.url();

    await page.getByRole('link', { name: 'Link a device' }).click();

    const desktop = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      await desktop.routeWebSocket('**/socket.io/**', (socket) => socket.close());

      await desktop.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      const peer = await desktop.newPage();

      await passwordStart(peer, email);

      const code = await readMailCode(email);

      await peer.getByLabel('Verification code', { exact: true }).fill(code);

      await expectLockedHome(peer);

      await peer.goto(vaultUnlockUrl(workspace));

      await expect(peer).toHaveURL(workspace);

      await expect(peer.getByRole('heading', { level: 1, name: /^(Vaults|Personal vault)$/ })).toBeVisible();

      await expect(openPersonal(peer)).toHaveCount(0);

      await expect(peer.getByRole('button', { name: 'Use fingerprint or face', exact: true })).toHaveCount(0);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      const pin = peer.getByLabel('Your PIN', { exact: true });

      await pin.fill('208146');

      await peer.getByLabel('Repeat your PIN').fill('208146');

      const request = peer.getByRole('button', { name: 'Request to link with a PIN' });
      const waitForPublication = () => peer.waitForResponse((response) => response.url().endsWith('/devices/pairing'));
      const [first] = await Promise.all([waitForPublication(), request.click()]);
      const previous = first.request().postDataJSON();

      await expireVaultPairing(previous.requestId);

      const restart = peer.getByRole('button', { name: 'Start again', exact: true });

      await expect(restart).toBeVisible({ timeout: 25_000 });

      await restart.click();

      await waitForRequestWindow(28);

      await pin.fill('208146');

      await peer.getByLabel('Repeat your PIN').fill('208146');

      const [next] = await Promise.all([waitForPublication(), request.click()]);
      const resumedRequest = next.request().postDataJSON();

      expect(resumedRequest.requestId).not.toBe(previous.requestId);
      expect(resumedRequest.deviceId).toBe(previous.deviceId);
      expect(resumedRequest.keys).toEqual(previous.keys);

      const reviewLink = peer.getByRole('link', { name: 'Review link for the other device', exact: true });

      await expect(reviewLink).toBeVisible();

      const href = await reviewLink.getAttribute('href');
      const relative = new URL(href!);
      const displayedCode = peer.getByRole('status', { name: /^Pairing code, / });
      const codeInput = page.getByLabel('Pairing code', { exact: true });
      const approveDevice = page.getByRole('button', { name: 'Approve this device' });

      const resumed = await page.context().newPage();

      await resumed.setExtraHTTPHeaders(authClientHeaders());

      await resumed.goto(relative.href);

      await expect(
        resumed.getByText('Unlock your vault on this device before approving another.', { exact: true }),
      ).toBeVisible();

      await reviewNotice(page, relative).click();

      await expect(displayedCode).toHaveText(/^[0-9]{4} [0-9]{4}$/);

      const pairingCode = await displayedCode.innerText();
      const wrongCode = String((Number(pairingCode[0]) + 1) % 10) + pairingCode.slice(1);

      await codeInput.fill(wrongCode);

      await approveDevice.click();

      await expect(restart).toBeVisible({ timeout: 25_000 });

      await expect(displayedCode).toHaveCount(0);

      await expect(peer.getByRole('link', { name: 'Unlock your vault' })).toHaveCount(0);

      await restart.click();

      await waitForRequestWindow(28);

      await pin.fill('208146');

      await peer.getByLabel('Repeat your PIN').fill('208146');

      const [retry] = await Promise.all([waitForPublication(), request.click()]);

      expect(retry.request().postDataJSON().requestId).not.toBe(resumedRequest.requestId);

      await expect(reviewLink).toBeVisible();

      const retryHref = await reviewLink.getAttribute('href');
      const retryUrl = new URL(retryHref!);

      await reviewNotice(page, retryUrl).click();

      await expect(page).toHaveURL(retryUrl.href);

      await expect(displayedCode).toHaveText(/^[0-9]{4} [0-9]{4}$/);

      const correctCode = await displayedCode.innerText();

      await codeInput.fill(correctCode);

      const [approval] = await Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/devices/approve'), { timeout: 45_000 }),
        approveDevice.click(),
      ]);

      expect(approval.status()).toBe(200);

      await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible();

      await expect(peer.getByRole('link', { name: 'Unlock your vault' })).toBeVisible({ timeout: 25_000 });

      await expect(peer.getByLabel('Approving device fingerprint', { exact: true })).toHaveCount(0);

      await expect(pin).toHaveCount(0);

      await waitForRequestWindow(20);

      await peer.getByRole('link', { name: 'Unlock your vault' }).click();

      await expectLedgerAccount(peer, note);

      await peer.reload();

      await pin.fill('208146');

      await expectLedgerAccount(peer, note);

      await resumed.close();
    } finally {
      await desktop.close();
    }
  },
);

async function countPasskeyAssertions(page: Page, extraOutput = false) {
  await page.addInitScript(
    ({ injectExtraOutput }) => {
      const get = navigator.credentials.get.bind(navigator.credentials);

      Object.defineProperty(navigator.credentials, 'get', {
        value: async (options: CredentialRequestOptions) => {
          const { dataset } = document.documentElement;

          dataset['passkeyAssertions'] = String(Number(dataset['passkeyAssertions'] ?? 0) + 1);
          dataset['passkeyActivation'] = String(navigator.userActivation.isActive);

          const input = options.publicKey?.extensions?.prf?.eval;

          dataset['passkeyPrfInput'] = input ? new TextDecoder().decode(input.first) : '';
          dataset['passkeySecondRequested'] = String(Boolean(input?.second));
          dataset['passkeyExtraOutput'] = 'false';

          const credential = await get(options);

          if (injectExtraOutput && input && credential instanceof PublicKeyCredential) {
            const extensions = credential.getClientExtensionResults();
            const results = extensions.prf?.results;

            if (results) {
              const second = new Uint8Array(32).fill(12).buffer;

              Object.defineProperty(credential, 'getClientExtensionResults', {
                value: () => ({ ...extensions, prf: { ...extensions.prf, results: { ...results, second } } }),
              });
              dataset['passkeyExtraOutput'] = 'true';
            }
          }

          return credential;
        },
      });
    },
    { injectExtraOutput: extraOutput },
  );
}

const assertionCount = (page: Page) =>
  page.evaluate(() => Number(document.documentElement.dataset['passkeyAssertions'] ?? 0));

for (const extraOutput of [false, true]) {
  test(
    `pairs two passkey devices with ${extraOutput ? 'an unsolicited second PRF output' : 'one PRF output'}`,
    { tag: '@pairing' },
    async ({ page, context, browser, browserName }, info) => {
      // eslint-disable-next-line playwright/no-skipped-test
      test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF on both devices');
      test.slow();

      await context.setExtraHTTPHeaders(authClientHeaders());

      await countPasskeyAssertions(page);

      await virtualPasskey(page);

      const email = await signup(page);

      await addSignInPasskey(page);

      await page.goto('/en/vault');

      await page.getByRole('button', { name: 'Set up my vault' }).click();

      await page.getByRole('button', { name: 'Use fingerprint or face' }).click();

      await saveRecoveryWords(page);

      const note = 'Synthetic note for passkey pairing';

      await publishLedgerAccount(page, note);

      await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

      const workspace = page.url();

      await page.getByRole('link', { name: 'Link a device' }).click();

      const setupAssertions = await assertionCount(page);

      await waitForRequestWindow(30);

      const peerContext = await browser.newContext({
        baseURL: info.project.use.baseURL,
        extraHTTPHeaders: authClientHeaders(),
      });

      try {
        const peer = await peerContext.newPage();

        const activities = await observeBrowserActivities(peer);

        await countPasskeyAssertions(peer, extraOutput);

        await virtualPasskey(peer);

        await passwordStart(peer, email);

        const factor = await readMailCode(email);

        await peer.getByLabel('Verification code', { exact: true }).fill(factor);

        await expectLockedHome(peer);

        await addSignInPasskey(peer);

        await enrollVaultPasskey(peer, workspace);

        await peer.getByRole('link', { name: 'Link a device' }).click();

        await peer.getByText('Other passkey options', { exact: true }).click();

        await expect(peer.getByRole('button', { name: 'Create a new passkey for this device' })).toHaveCount(0);

        await peer.getByRole('button', { name: 'Request to link with a passkey', exact: true }).click();

        const code = peer.getByRole('status', { name: /^Pairing code, / });

        await expect(code).toHaveText(/^[0-9]{4} [0-9]{4}$/);

        await expect(peer.locator('html')).toHaveAttribute('data-passkey-activation', 'true');

        await expect.poll(() => assertionCount(peer)).toBe(1);

        await expect(peer.locator('html')).toHaveAttribute('data-passkey-prf-input', 'nive.vault.prf.personal.v1');

        await expect(peer.locator('html')).toHaveAttribute('data-passkey-second-requested', 'false');

        await expect(peer.locator('html')).toHaveAttribute('data-passkey-extra-output', String(extraOutput));

        const href = await peer.getByRole('link', { name: 'Review link for the other device' }).getAttribute('href');

        await reviewNotice(page, new URL(href!)).click();

        const pairingCode = await code.innerText();

        await page.getByLabel('Pairing code', { exact: true }).fill(pairingCode);

        await expect.poll(() => assertionCount(page)).toBe(setupAssertions);

        await waitForRequestWindow(24);

        const [answer] = await Promise.all([
          page.waitForRequest(
            (request) =>
              request.url().endsWith('/code') && request.method() === 'POST' && request.postDataJSON()?.step === 'a1',
          ),
          page.getByRole('button', { name: 'Approve this device', exact: true }).click(),
        ]);

        expect(answer.method()).toBe('POST');

        await expect.poll(() => assertionCount(page)).toBe(setupAssertions + 1);

        await expect(page.locator('html')).toHaveAttribute('data-passkey-activation', 'true');

        await expect(page.locator('html')).toHaveAttribute('data-passkey-prf-input', 'nive.vault.prf.personal.v1');

        await expect(page.locator('html')).toHaveAttribute('data-passkey-second-requested', 'false');

        await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible({ timeout: 45_000 });

        await peer.getByRole('link', { name: 'Unlock your vault', exact: true }).click({ timeout: 30_000 });

        await expectLedgerAccount(peer, note);

        await expect.poll(() => assertionCount(peer)).toBe(1);

        await expect.poll(() => assertionCount(page)).toBe(setupAssertions + 1);

        expect(activities).toEqual([]);
      } finally {
        await peerContext.close();
      }
    },
  );
}
