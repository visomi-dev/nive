import { personalLedgerObjectId } from '@nive/finance';
import { readMailCode } from '@visomi-stack/dev-testing';
import { deviceProofSchema } from '@visomi-stack/shared-db';

import {
  authClientHeaders,
  expect,
  expectLockedHome,
  test,
  signup,
  passwordStart,
  vaultUnlockUrl,
  waitForRequestWindow,
  createAccountPasskey,
} from './support/fixtures';
import {
  personalTopic,
  expectLedgerAccount,
  ledgerAccount,
  openPersonal,
  openPersonalVaultDetails,
  publishLedgerAccount,
  vaultSync,
} from './support/ledger';
import { backUpOfflineLedger, rejectLoginOnlyWatch, replicaLedger } from './support/vault-object-backup';

test(
  'backs up the personal ledger to private object storage and restores it only after recipient pairing',
  { tag: '@backup' },
  async ({ page, context, browser, browserName }, info) => {
    test.slow();

    const backup = await backUpOfflineLedger(page, context);

    expect(backup.activity.exposedSecret).toBe(false);

    // eslint-disable-next-line playwright/no-conditional-in-test -- Recipient pairing uses Chromium CDP.
    if (browserName !== 'chromium') {
      return;
    }

    const {
      activity,
      attemptsBeforePairing,
      committed,
      email,
      movement,
      movementAccount,
      nextNote,
      note,
      objects,
      observe,
      offlineNote,
      panel,
      pin,
      receipt,
      request,
      s3,
      workspace,
    } = backup;
    const block = objects.find(({ objectId }) => objectId !== personalLedgerObjectId)!;
    const emptyReplica = { outbox: [], units: [] };

    await openPersonalVaultDetails(page);

    await panel.getByRole('link', { name: 'Link a device' }).click();

    await expect(page.getByRole('status').filter({ hasText: 'Waiting for a link request…' })).toBeVisible();

    const pairingUrl = page.url();
    const recipientContext = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });
    const outsiderContext = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const recipient = await recipientContext.newPage();
      const outsider = await outsiderContext.newPage();
      const hints: unknown[] = [];
      let vaultConnections = 0;

      recipient.on('websocket', (socket) => {
        socket.on('framereceived', ({ payload }) => {
          if (typeof payload === 'string' && payload.startsWith('40/vault,')) {
            vaultConnections++;
          }

          if (typeof payload === 'string' && payload.startsWith('42/vault,')) {
            hints.push(JSON.parse(payload.slice('42/vault,'.length)));
          }
        });
      });

      recipient.on('request', observe);
      const cdp = await recipientContext.newCDPSession(recipient);

      await cdp.send('WebAuthn.enable');

      const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
          hasPrf: true,
        },
      });

      await signup(outsider);

      const denied = outsider.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/product'));

      await outsider.goto(workspace.href);

      const checks = await Promise.all([denied, outsider.request.get(request.url().replace('/sync/push', '/devices'))]);

      expect(checks.map((response) => response.status())).toEqual([403, 403]);

      await expect(outsider.getByText('This account doesn’t have access to the backup workspace.')).toBeVisible();

      await expect(openPersonal(outsider)).toHaveCount(0);

      await outsider.goto(vaultUnlockUrl(workspace));

      await expect(outsider.getByText('This account doesn’t have access to the backup workspace.')).toBeVisible();

      await expect(outsider.getByRole('button', { name: 'Use a passkey', exact: true })).toHaveCount(0);

      await expect(openPersonal(outsider)).toHaveCount(0);

      await passwordStart(recipient, email);

      const code = await readMailCode(email);

      await recipient.getByLabel('Verification code', { exact: true }).fill(code);

      await expectLockedHome(recipient);

      await createAccountPasskey(recipient, email);

      await recipient.goto(workspace.href);

      const ids = async () => {
        const result = await cdp.send('WebAuthn.getCredentials', { authenticatorId });

        expect(result.credentials.map(({ rpId }) => rpId).sort()).toEqual(['www.nive.localhost']);

        return result.credentials.map((c) => c.credentialId).sort();
      };
      const registered = await ids();

      expect(registered).toHaveLength(1);

      let recipientPrompts = 0;

      cdp.on('WebAuthn.credentialAsserted', () => recipientPrompts++);

      await expect(
        recipient.getByText('Use a linked device or your 12 words to unlock your vault here.', { exact: true }),
      ).toBeVisible();

      await expect(openPersonal(recipient)).toHaveCount(0);

      await expect(recipient.getByText(note, { exact: true })).toHaveCount(0);

      await expect(replicaLedger(recipient)).resolves.toEqual(emptyReplica);

      const pullPath = new URL(request.url()).pathname.replace(/\/push$/, '/pull');
      const loginOnlyPull = await recipient.evaluate(async (path) => {
        const session = await fetch('/api/auth/session');
        const raw: unknown = await session.json();
        const { csrfToken } = raw as { csrfToken: string };
        const response = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
          body: JSON.stringify({ protocols: [2], head: { cursor: 0, checkpoint: null } }),
        });

        const body = await response.json();

        return { status: response.status, body };
      }, pullPath);

      expect(loginOnlyPull).toEqual({ status: 403, body: { error: 'device_approval_required' } });

      await rejectLoginOnlyWatch(recipientContext, workspace.origin);

      await recipientContext.setExtraHTTPHeaders(authClientHeaders());

      await recipient.getByRole('link', { name: 'Link a device' }).click();

      await expect(recipient).toHaveURL(pairingUrl);

      await recipient.evaluate(() => {
        const original = navigator.credentials.get.bind(navigator.credentials);

        Object.defineProperty(navigator.credentials, 'get', {
          configurable: true,
          value: async () => {
            Object.defineProperty(navigator.credentials, 'get', { configurable: true, value: original });

            throw new DOMException('Synthetic cancellation', 'NotAllowedError');
          },
        });
      });

      await recipient.getByRole('button', { name: 'Request to link with a passkey' }).click();

      await expect(
        recipient.getByRole('status').filter({ hasText: 'You canceled the request. Your vault is still locked.' }),
      ).toBeVisible();

      const afterCancellation = await ids();

      expect(afterCancellation).toEqual(registered);
      const publish = () =>
        Promise.all([
          recipient.waitForResponse((response) => response.url().endsWith('/devices/pairing')),
          recipient.getByRole('button', { name: 'Request to link with a passkey' }).click(),
        ]);
      const [publication] = await publish();

      expect(publication.ok()).toBe(true);
      const original = deviceProofSchema.parse(publication.request().postDataJSON());
      const displayedCode = recipient.getByRole('status', { name: /^Pairing code, / });

      await expect(displayedCode).toHaveText(/^[0-9]{4} [0-9]{4}$/);

      await waitForRequestWindow(26);

      await recipient.reload();

      const restart = recipient.getByRole('button', { name: 'Start again', exact: true });

      await expect(restart).toBeVisible();

      await expect(displayedCode).toHaveCount(0);

      await restart.click();

      const [retryPublication] = await publish();

      expect(retryPublication.ok()).toBe(true);
      const afterRestart = await ids();

      expect(afterRestart).toEqual(registered);
      const proof = deviceProofSchema.parse(retryPublication.request().postDataJSON());
      const devicePath = new URL(retryPublication.url());

      expect(proof.requestId).not.toBe(original.requestId);
      expect(proof.deviceId).toBe(original.deviceId);

      const readPairing = await outsiderContext.request.get(`${devicePath.href}/${proof.requestId}`);
      const outsiderRequests = await outsiderContext.request.get('/api/vault/pairing-requests');
      const outsiderPending = await outsiderRequests.json();

      expect(readPairing.ok()).toBe(false);
      expect(outsiderRequests.ok()).toBe(true);
      expect(outsiderPending).toEqual([]);

      await expect(displayedCode).toHaveText(/^[0-9]{4} [0-9]{4}$/);

      await expect(recipient.getByLabel('Pairing request', { exact: true })).toHaveCount(0);

      await waitForRequestWindow(16);

      const deniedDelivery = await recipientContext.request.get(
        devicePath.href.replace(/\/pairing$/, `/${proof.deviceId}/delivery`),
      );

      expect(deniedDelivery.status()).toBe(404);

      await expect(recipient.getByRole('link', { name: 'Unlock your vault' })).toHaveCount(0);

      await expect(replicaLedger(recipient)).resolves.toEqual(emptyReplica);

      await page
        .getByRole('link', { name: 'Review request', exact: true })
        .and(page.locator(`[href$="requestId=${proof.requestId}"]`))
        .click();

      const pairingCode = await displayedCode.innerText();

      await page.getByLabel('Pairing code', { exact: true }).fill(pairingCode);

      await page.getByLabel('Your PIN', { exact: true }).fill(pin);

      await page.getByRole('button', { name: 'Approve this device' }).click();

      await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible({ timeout: 45_000 });

      await expect(recipient.getByRole('link', { name: 'Unlock your vault' })).toBeVisible({ timeout: 25_000 });

      expect(recipientPrompts).toBe(2);

      const replace = async (body: string) => {
        const result = await s3('PUT', block.key, body);

        await result.body?.cancel();
      };

      await replace(block.wire.slice(1));

      const [failed] = await Promise.all([
        recipient.waitForResponse((response) => response.url().endsWith('/sync/pull')),
        recipient.getByRole('link', { name: 'Unlock your vault' }).click(),
      ]);

      await expect(recipient).toHaveURL(workspace.href);

      expect(failed.status()).toBe(503);

      await expect(
        recipient.getByText(
          'We couldn’t verify your backup. Your data is still on this device, and you can try again later.',
        ),
      ).toBeVisible();

      await expect(replicaLedger(recipient)).resolves.toEqual(emptyReplica);

      await replace(block.wire);

      const retry = recipient.getByRole('button', { name: 'Sync data again' });

      await expect(retry).toBeVisible();

      const [download] = await Promise.all([
        recipient.waitForResponse((response) => response.url().endsWith('/sync/pull')),
        retry.click(),
      ]);

      expect(download.ok()).toBe(true);

      await openPersonal(recipient).click();

      await personalTopic(recipient, 'accounts');

      await expect(ledgerAccount(recipient, note)).toBeVisible();

      await personalTopic(recipient, 'movements');

      await expect(movement(recipient)).toContainText('$12.34');

      await expect(movement(recipient)).toContainText(movementAccount);

      await personalTopic(recipient, 'accounts');

      const restored = await replicaLedger(recipient);

      expect(restored).toEqual(committed);

      await expect.poll(() => vaultConnections).toBeGreaterThan(0);

      await personalTopic(page, 'accounts');

      await expect(ledgerAccount(page, note)).toBeVisible();

      await waitForRequestWindow();

      await recipient.setViewportSize({ width: 390, height: 844 });

      const content = recipient.getByRole('main');
      const indicator = recipient.locator('app-vault-sync-indicator');
      const indicatorStatus = indicator.getByRole('status');
      const recipientUrl = recipient.url();
      const nextHint = ['vault:changed', receipt.cursor + 1];

      await expect(indicatorStatus).toHaveText('Your data is synced');

      const originalBox = await content.boundingBox();
      let releasePull!: () => void;
      const paused = new Promise<void>((resolve) => {
        releasePull = resolve;
      });

      await recipient.route('**/sync/pull', async (route) => {
        await paused;

        await route.continue();
      });

      try {
        await publishLedgerAccount(page, nextNote);

        await expect.poll(() => hints).toEqual([nextHint]);

        await expect(ledgerAccount(recipient, note)).toBeVisible();

        await expect(ledgerAccount(recipient, nextNote)).toHaveCount(0);

        await expect(replicaLedger(recipient)).resolves.toEqual(restored);

        await expect(indicatorStatus).toHaveText('Syncing your data…');

        await expect(content.boundingBox()).resolves.toEqual(originalBox);
      } finally {
        releasePull();
      }

      await expect(ledgerAccount(recipient, nextNote)).toBeVisible();

      await expect(indicatorStatus).toHaveText('Your data is synced');

      await expect(content.boundingBox()).resolves.toEqual(originalBox);

      await expect(recipient).toHaveURL(recipientUrl);

      await recipient.unroute('**/sync/pull');

      const prior = await replicaLedger(recipient);

      expect(
        prior.units.find((envelope) => envelope.context.objectId === personalLedgerObjectId)?.context.revision,
      ).toBe(2);

      const connectionsBeforeLock = vaultConnections;

      await recipient.evaluate(() => window.dispatchEvent(new Event('pagehide')));

      const returning = recipient.getByRole('region', { name: 'Welcome back', exact: true });

      await expect(returning.getByRole('button', { name: 'Unlock', exact: true })).toBeVisible();

      await waitForRequestWindow();

      await expect(vaultSync(page)).toHaveText('Your data is synced', { timeout: 70_000 });

      await publishLedgerAccount(page, offlineNote);

      await expect(ledgerAccount(recipient, note)).toHaveCount(0);

      await expect(replicaLedger(recipient)).resolves.toEqual(prior);

      expect(hints).toEqual([nextHint]);

      await recipient.bringToFront();

      await recipient.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));

      await expect(ledgerAccount(recipient, offlineNote)).toBeVisible();

      await expect.poll(() => vaultConnections).toBeGreaterThan(connectionsBeforeLock);

      await expect(indicatorStatus).toHaveText('Your data is synced');

      // The localized offline reopen starts a separate visit after the accelerated linking and live-sync journey.
      await recipientContext.setExtraHTTPHeaders(authClientHeaders());

      await recipient.route('**/sync/pull', (route) => route.abort());

      const localized = workspace.href.replace('/en/', '/es/');
      const localizedDocument = await recipient.goto(localized);

      expect(localizedDocument?.status()).toBe(200);

      await expect(recipient).toHaveURL(vaultUnlockUrl(localized));

      await expect(recipient.getByRole('heading', { name: 'Desbloquea tu bóveda', level: 1 })).toBeVisible();

      await expect(recipient.getByText(note, { exact: true })).toHaveCount(0);

      const locked = recipient.getByRole('region', { name: 'Desbloquea tu bóveda', exact: true });

      await expect(
        locked.getByText('Tu dispositivo te pedirá tu huella, tu rostro o su PIN.', { exact: true }),
      ).toBeVisible();

      await locked.getByRole('button', { name: 'Usar llave de acceso', exact: true }).click();

      await expectLedgerAccount(recipient, offlineNote);

      await expect(openPersonal(recipient)).toBeVisible();

      await expect(recipient.locator('header').getByRole('button', { name: /bloquear/i })).toHaveCount(0);

      const fits = await recipient.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

      expect(fits).toBe(true);

      expect(activity.uploads).toBe(attemptsBeforePairing + 2);
      expect(activity.exposedSecret).toBe(false);
    } finally {
      await Promise.all([recipientContext.close(), outsiderContext.close()]);
    }
  },
);
