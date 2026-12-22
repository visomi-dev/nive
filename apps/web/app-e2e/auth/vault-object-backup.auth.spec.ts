import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { BrowserContext, Page, Request } from '@playwright/test';
import { backupS3Client } from '@visomi-stack/dev-testing/s3';
import {
  deviceProofSchema,
  serializeDataEnvelope,
  syncProtocolOfferSchema,
  syncWriteSchema,
  type DataEnvelope,
} from '@visomi-stack/shared-db';
import { Pool } from 'pg';
import { io } from 'socket.io-client';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  createLedgerAccount,
  expectLedgerAccount,
  ledgerAccount,
  openPersonal,
  publishLedgerAccount,
  vaultSync,
} from './support/ledger';
import {
  authClientHeaders,
  saveRecoveryKey,
  expect,
  test,
  signup,
  passwordStart,
  vaultUnlockUrl,
  addSignInPasskey,
  enrollVaultPasskey,
} from './support/fixtures';

function persistenceRequestBody(request: Request): string {
  return request.url().includes('/api/vault/') ? (request.postData() ?? '') : '';
}

async function replicaLedger(page: Page, objectId: string): Promise<{ pending?: DataEnvelope; stored?: DataEnvelope }> {
  return page.evaluate(async (id) => {
    const databases = await indexedDB.databases();
    const name = databases.find((database) => database.name?.startsWith('visomi-sync:'))?.name;

    if (!name) {
      return {};
    }

    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const read = <T>(store: string) =>
      new Promise<T[]>((resolve, reject) => {
        const request = database.transaction(store).objectStore(store).getAll();

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });

    try {
      const [outbox, records] = await Promise.all([
        read<{ value: { envelope: DataEnvelope } }>('outbox'),
        read<DataEnvelope>('units'),
      ]);

      return {
        pending: outbox.map((row) => row.value.envelope).find((envelope) => envelope.context.objectId === id),
        stored: records.find((envelope) => envelope.context.objectId === id),
      };
    } finally {
      database.close();
    }
  }, objectId);
}

async function objectFor(scopeId: string, objectId: string, envelope: DataEnvelope) {
  const directory = process.env['E2E_TELEMETRY_DIR']!;
  const [database, storage] = await Promise.all([
    readFile(join(directory, 'database.json'), 'utf8'),
    readFile(join(directory, 's3.json'), 'utf8'),
  ]);
  const pool = new Pool({ connectionString: JSON.parse(database).url as string });
  const wire = serializeDataEnvelope(envelope);
  const digest = createHash('sha256').update(wire).digest('base64url');
  const endpoint = JSON.parse(storage).endpoint as string;
  const s3 = backupS3Client(endpoint);

  try {
    const results = await pool.query<{ envelope: { id: string }; bytes: number }>(
      `
      select envelope, bytes from vault_opaque_units where scope_id = $1 and id = $2
      union all select envelope, bytes from vault_opaque_events where scope_id = $1
    `,
      [scopeId, objectId],
    );

    expect(results.rows).toHaveLength(2);
    const reference = {
      format: 'vault-object',
      version: 1,
      id: results.rows[0].envelope.id,
      digest,
      generation: envelope.context.key.generation,
    };

    expect(results.rows).toEqual(
      Array.from({ length: 2 }, () => ({ envelope: reference, bytes: Buffer.byteLength(wire) })),
    );
    const key = `vault-backups/${scopeId}/${reference.id}`;
    const result = await s3('GET', key);
    const stored = await result.text();

    expect(stored).toBe(wire);

    return { key, wire, endpoint };
  } finally {
    await pool.end();
  }
}

async function rejectLoginOnlyWatch(context: BrowserContext, origin: string) {
  const cookies = await context.cookies(origin);
  const socket = io(`${origin}/vault`, {
    autoConnect: false,
    reconnection: false,
    transports: ['websocket'],
    extraHeaders: { origin, cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; ') },
  });

  try {
    const result = await new Promise<string>((resolve) => {
      socket.once('connect_error', (error) => resolve(error.message));
      socket.once('connect', () => resolve('connected'));
      socket.connect();
    });

    expect(result).toBe('device_approval_required');
  } finally {
    socket.disconnect();
  }
}

test(
  'backs up the personal ledger to private object storage and restores it only after recipient pairing',
  { tag: '@backup' },
  async ({ page, context, browser, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(
      browserName !== 'chromium',
      'Requires Chromium CDP and a virtual WebAuthn PRF authenticator for the recipient',
    );
    test.slow();

    await context.setExtraHTTPHeaders(authClientHeaders());

    await context.addInitScript(() => {
      Object.defineProperty(window, 'PublicKeyCredential', { value: undefined, configurable: true });
    });

    const note = 'SYNTHETIC_VAULT_BACKUP_SAME_NOTE';
    const nextNote = `${note}_SECOND`;
    const offlineNote = `${note}_WHILE_LOCKED`;
    const pin = '048261';
    let exposedSecret = false;
    let uploads = 0;
    const observe = (request: Request) => {
      const payload = persistenceRequestBody(request);

      exposedSecret ||= payload.includes(note) || /"048261"|"(?:pin|prf|methodId|secret)"\s*:/.test(payload);
      uploads += Number(request.url().endsWith('/sync/push'));
    };

    page.on('request', observe);
    const email = await signup(page);

    await page.goto('/en/vault');

    const panel = page.locator('app-vault-page');

    await expect(page.getByRole('heading', { name: 'Vault', level: 1 })).toBeVisible();

    await panel.getByRole('button', { name: 'Set up my vault' }).click();

    await panel.getByRole('button', { name: 'Use a PIN on this device' }).click();

    await panel.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

    await panel.getByLabel('Confirm your new PIN', { exact: true }).fill(pin);

    await panel.getByRole('button', { name: 'Set up with PIN' }).click();

    await saveRecoveryKey(page);

    const workspace = new URL(page.url());
    const objectId = '8d1d93a7-0c32-4cea-9e21-729ba9e87cc1';

    await openPersonal(page).click();

    await expect(page.getByRole('region', { name: 'Accounts and balances', exact: true })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await context.setOffline(true);

    await createLedgerAccount(page, note);

    await expect(page.getByText('Saved on this device. Waiting for backup.')).toBeVisible();

    await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Waiting for backup');

    const source = await replicaLedger(page, objectId);

    expect(source.stored).toBeUndefined();
    expect(source.pending).toBeDefined();
    const [request] = await Promise.all([
      page.waitForRequest((candidate) => candidate.url().endsWith('/sync/push')),
      context.setOffline(false),
    ]);
    const uploaded = syncWriteSchema.extend({ protocols: syncProtocolOfferSchema }).parse(request.postDataJSON());

    expect(uploaded.protocols).toEqual([uploaded.protocol]);
    expect(uploaded.envelope).toEqual(source.pending);

    await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Your data is synced');

    const attemptsBeforePairing = uploads;

    const committed = await replicaLedger(page, objectId);

    expect(committed.stored).toEqual(uploaded.envelope);
    expect(committed.pending).toBeUndefined();
    const object = await objectFor(workspace.searchParams.get('scopeId')!, objectId, uploaded.envelope);

    await page.goBack();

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
    const s3 = backupS3Client(object.endpoint);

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

      const denied = outsider.waitForResponse((response) => response.url().endsWith('/private-resources/devices'));

      await outsider.goto(workspace.href);

      const deniedResponse = await denied;

      expect(deniedResponse.status()).toBe(403);

      await expect(outsider.getByText('This account doesn’t have access to the backup workspace.')).toBeVisible();

      await expect(openPersonal(outsider)).toHaveCount(0);

      await outsider.goto(vaultUnlockUrl(workspace));

      await expect(outsider.getByText('This account doesn’t have access to the backup workspace.')).toBeVisible();

      await expect(outsider.getByRole('button', { name: 'Use a passkey', exact: true })).toHaveCount(0);

      await expect(openPersonal(outsider)).toHaveCount(0);

      await passwordStart(recipient, email);

      const code = await readMailCode(email);

      await recipient.getByLabel('Verification code', { exact: true }).fill(code);

      await expect(recipient.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

      await addSignInPasskey(recipient);

      await enrollVaultPasskey(recipient, workspace.href);

      const ids = async () => {
        const result = await cdp.send('WebAuthn.getCredentials', { authenticatorId });

        expect(result.credentials.map(({ rpId }) => rpId).sort()).toEqual(['nive.localhost', 'vault.nive.localhost']);

        return result.credentials.map((c) => c.credentialId).sort();
      };
      const registered = await ids();

      expect(registered).toHaveLength(2);

      await expect(recipient.getByText(/Link this browser from a device that can open your vault/)).toBeVisible();

      await expect(openPersonal(recipient)).toHaveCount(0);

      await expect(recipient.getByText(note, { exact: true })).toHaveCount(0);

      await expect(replicaLedger(recipient, objectId)).resolves.toEqual({});

      const pullPath = new URL(request.url()).pathname.replace(/\/push$/, '/pull');
      const loginOnlyPull = await recipient.evaluate(async (path) => {
        const session = await fetch('/api/auth/session');
        const raw: unknown = await session.json();
        const { csrfToken } = raw as { csrfToken: string };
        const response = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
          body: JSON.stringify({ protocol: 1, head: { cursor: 0, checkpoint: null } }),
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

      const deniedDelivery = await recipientContext.request.get(
        devicePath.href.replace(/\/pairing$/, `/${proof.deviceId}/delivery`),
      );

      expect(deniedDelivery.status()).toBe(404);

      await expect(recipient.getByRole('link', { name: 'Unlock your vault' })).toHaveCount(0);

      await expect(replicaLedger(recipient, objectId)).resolves.toEqual({});

      await page
        .getByRole('link', { name: 'Review request', exact: true })
        .and(page.locator(`[href$="requestId=${proof.requestId}"]`))
        .click();

      const pairingCode = await displayedCode.innerText();

      await page.getByLabel('Pairing code', { exact: true }).fill(pairingCode);

      await page.getByLabel('Confirm local PIN', { exact: true }).fill(pin);

      await page.getByRole('button', { name: 'Approve this device' }).click();

      await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible({ timeout: 45_000 });

      await recipient.getByRole('button', { name: 'Link with a passkey' }).click({ timeout: 25_000 });

      await expect(recipient.getByRole('link', { name: 'Unlock your vault' })).toBeVisible({ timeout: 25_000 });

      const replace = async (body: string) => {
        const result = await s3('PUT', object.key, body);

        await result.body?.cancel();
      };

      await replace(object.wire.slice(1));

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

      await expect(replicaLedger(recipient, objectId)).resolves.toEqual({});

      await replace(object.wire);

      const retry = recipient.getByRole('button', { name: 'Sync data again' });

      await expect(retry).toBeVisible();

      const [download] = await Promise.all([
        recipient.waitForResponse((response) => response.url().endsWith('/sync/pull')),
        retry.click(),
      ]);

      expect(download.ok()).toBe(true);

      await openPersonal(recipient).click();

      await expect(ledgerAccount(recipient, note)).toBeVisible();

      const restored = await replicaLedger(recipient, objectId);

      expect(restored.stored).toEqual(uploaded.envelope);
      expect(restored.pending).toBeUndefined();

      await expect.poll(() => vaultConnections).toBeGreaterThan(0);

      await page.goto(workspace.href);

      await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

      await openPersonal(page).click();

      await expect(ledgerAccount(page, note)).toBeVisible();

      await recipient.setViewportSize({ width: 390, height: 844 });

      const indicator = recipient.locator('app-vault-sync-indicator');
      const indicatorStatus = indicator.getByRole('status');
      const recipientUrl = recipient.url();

      await expect(indicatorStatus).toHaveText('Your data is synced');

      const originalBox = await indicator.boundingBox();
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

        await expect.poll(() => hints).toEqual([['vault:changed', 2]]);

        await expect(ledgerAccount(recipient, note)).toBeVisible();

        await expect(ledgerAccount(recipient, nextNote)).toHaveCount(0);

        await expect(replicaLedger(recipient, objectId)).resolves.toEqual(restored);

        await expect(indicatorStatus).toHaveText('Syncing your data…');

        await expect(indicator.boundingBox()).resolves.toEqual(originalBox);
      } finally {
        releasePull();
      }

      await expect(ledgerAccount(recipient, nextNote)).toBeVisible();

      await expect(indicatorStatus).toHaveText('Your data is synced');

      await expect(indicator.boundingBox()).resolves.toEqual(originalBox);

      await expect(recipient).toHaveURL(recipientUrl);

      await recipient.unroute('**/sync/pull');

      const prior = await replicaLedger(recipient, objectId);

      expect(prior.stored?.context.revision).toBe(2);

      const connectionsBeforeLock = vaultConnections;

      await recipient.evaluate(() => window.dispatchEvent(new Event('pagehide')));

      await expect(recipient.getByRole('button', { name: 'Unlock your vault' })).toBeVisible();

      await publishLedgerAccount(page, offlineNote);

      await expect(ledgerAccount(recipient, note)).toHaveCount(0);

      await expect(replicaLedger(recipient, objectId)).resolves.toEqual(prior);

      expect(hints).toEqual([['vault:changed', 2]]);

      await recipient.getByRole('button', { name: 'Unlock your vault' }).click();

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

      await expect(locked.getByText('Desbloquea tu bóveda para ver tu dinero.', { exact: true })).toBeVisible();

      await locked.getByRole('button', { name: 'Usar llave de acceso', exact: true }).click();

      await expectLedgerAccount(recipient, offlineNote);

      await expect(openPersonal(recipient)).toBeVisible();

      await expect(recipient.locator('header').getByRole('button', { name: /bloquear/i })).toHaveCount(0);

      const fits = await recipient.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

      expect(fits).toBe(true);

      expect(uploads).toBe(attemptsBeforePairing + 2);
      expect(exposedSecret).toBe(false);
    } finally {
      await Promise.all([recipientContext.close(), outsiderContext.close()]);
    }
  },
);
