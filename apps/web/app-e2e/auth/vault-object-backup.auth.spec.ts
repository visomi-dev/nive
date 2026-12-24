import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { personalLedgerObjectId } from '@nive/finance';
import type { BrowserContext, Page, Request } from '@playwright/test';
import { backupS3Client } from '@visomi-stack/dev-testing/s3';
import {
  dataEnvelopeSchema,
  deviceProofSchema,
  serializeDataEnvelope,
  syncBatchSchema,
  syncProtocolOfferSchema,
  syncPushReceiptSchema,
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
  saveRecoveryWords,
  expect,
  expectLockedHome,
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

async function replicaLedger(page: Page) {
  return page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const name = databases.find((database) => database.name?.startsWith('visomi-sync:'))?.name;

    if (!name) {
      return { outbox: [], units: [] };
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
      const [outbox, units] = await Promise.all([read<unknown>('outbox'), read<DataEnvelope>('units')]);

      return { outbox, units };
    } finally {
      database.close();
    }
  });
}

async function backupObjects(scopeId: string, envelopes: DataEnvelope[]) {
  const directory = process.env['E2E_TELEMETRY_DIR']!;
  const [database, storage] = await Promise.all([
    readFile(join(directory, 'database.json'), 'utf8'),
    readFile(join(directory, 's3.json'), 'utf8'),
  ]);
  const pool = new Pool({ connectionString: JSON.parse(database).url as string });
  const s3 = backupS3Client(JSON.parse(storage).endpoint as string);

  try {
    const { rows } = await pool.query<{ id: string | null; cursor: number; envelope: { id: string }; bytes: number }>(
      `
      select id, cursor, envelope, bytes from vault_opaque_units where scope_id = $1
      union all select null, cursor, envelope, bytes from vault_opaque_events where scope_id = $1
    `,
      [scopeId],
    );

    expect(rows).toHaveLength(2 * envelopes.length);
    const objects = await Promise.all(
      envelopes.map(async (envelope) => {
        const { objectId } = envelope.context;
        const unit = rows.find(({ id }) => id === objectId);

        expect(unit, `Current backup reference for ${objectId}`).toBeDefined();
        const wire = serializeDataEnvelope(envelope);
        const reference = {
          format: 'vault-object',
          version: 1,
          id: unit!.envelope.id,
          digest: createHash('sha256').update(wire).digest('base64url'),
          generation: envelope.context.key.generation,
        };
        const stored = { cursor: unit!.cursor, envelope: reference, bytes: Buffer.byteLength(wire) };

        expect(unit).toEqual({ id: objectId, ...stored });
        expect(rows.filter(({ id, cursor }) => id === null && cursor === stored.cursor)).toEqual([
          { id: null, ...stored },
        ]);
        const key = `vault-backups/${scopeId}/${reference.id}`;
        const result = await s3('GET', key);
        const body = await result.text();

        expect(body).toBe(wire);

        return { objectId, key, wire };
      }),
    );

    return { objects, s3 };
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
    const movementAccount = `${note}_CASH`;
    const movementNote = `${note}_EXPENSE`;
    const movement = (p: Page) =>
      p
        .getByRole('list', { name: 'Movement list' })
        .getByRole('listitem')
        .filter({ has: p.getByText(movementNote, { exact: true }) });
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

    await panel.getByRole('button', { name: 'Use a PIN' }).click();

    await panel.getByLabel('Your PIN', { exact: true }).fill(pin);

    await panel.getByLabel('Repeat your PIN', { exact: true }).fill(pin);

    await panel.getByRole('button', { name: 'Create PIN' }).click();

    await saveRecoveryWords(page);

    const workspace = new URL(page.url());

    await openPersonal(page).click();

    await expect(page.getByRole('region', { name: 'Accounts and balances', exact: true })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await context.setOffline(true);

    await createLedgerAccount(page, note);

    await createLedgerAccount(page, movementAccount);

    const movements = page.getByRole('region', { name: 'Movements' });

    await movements.getByLabel('Movement type', { exact: true }).first().selectOption('expense');

    await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${movementAccount} (MXN)` });

    await movements.getByLabel('Amount', { exact: true }).fill('12.34');

    await movements.getByRole('textbox', { name: 'Note', exact: true }).fill(movementNote);

    await movements.getByRole('button', { name: 'Save movement', exact: true }).click();

    await expect(movement(page)).toContainText('MXN 12.34');

    await expect(page.getByText('Saved on this device. Waiting for backup.')).toBeVisible();

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Waiting for backup');

    const source = await replicaLedger(page);

    expect(source.units).toEqual([]);
    expect(source.outbox).toHaveLength(1);
    const draft = dataEnvelopeSchema.parse(source.outbox[0]);

    expect(draft.context.objectId).toBe(personalLedgerObjectId);
    expect(draft.algorithm).toBe('A256GCM');
    expect(JSON.stringify(draft)).not.toContain(note);

    const [push] = await Promise.all([
      page.waitForResponse((candidate) => candidate.url().endsWith('/sync/push')),
      context.setOffline(false),
    ]);
    const request = push.request();
    const uploaded = syncBatchSchema.extend({ protocols: syncProtocolOfferSchema }).parse(request.postDataJSON());

    expect(uploaded.protocols).toEqual([2]);
    const envelopes = uploaded.writes.map(({ envelope }) => envelope);

    expect(envelopes).toHaveLength(2);
    const index = envelopes.find((envelope) => envelope.context.objectId === personalLedgerObjectId);

    expect(index?.context.revision).toBe(draft.context.revision);
    for (const envelope of envelopes) {
      expect(envelope.algorithm).toBe('A256GCM');
      expect(serializeDataEnvelope(envelope)).not.toContain(note);
    }

    expect(push.ok()).toBe(true);
    const receiptBody: unknown = await push.json();
    const receipt = syncPushReceiptSchema.parse(receiptBody);

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

    const attemptsBeforePairing = uploads;

    const committed = await replicaLedger(page);

    expect(committed.units).toHaveLength(envelopes.length);
    expect(committed.units).toEqual(expect.arrayContaining(envelopes));
    expect(committed.outbox).toEqual([]);
    const { objects, s3 } = await backupObjects(workspace.searchParams.get('scopeId')!, envelopes);
    const block = objects.find(({ objectId }) => objectId !== personalLedgerObjectId)!;
    const emptyReplica = { outbox: [], units: [] };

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

      await expectLockedHome(recipient);

      await addSignInPasskey(recipient);

      await enrollVaultPasskey(recipient, workspace.href);

      const ids = async () => {
        const result = await cdp.send('WebAuthn.getCredentials', { authenticatorId });

        expect(result.credentials.map(({ rpId }) => rpId).sort()).toEqual(['nive.localhost', 'vault.nive.localhost']);

        return result.credentials.map((c) => c.credentialId).sort();
      };
      const registered = await ids();

      expect(registered).toHaveLength(2);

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

      await recipient.getByRole('button', { name: 'Link with a passkey' }).click({ timeout: 25_000 });

      await expect(recipient.getByRole('link', { name: 'Unlock your vault' })).toBeVisible({ timeout: 25_000 });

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

      await expect(ledgerAccount(recipient, note)).toBeVisible();

      await expect(movement(recipient)).toContainText('MXN 12.34');

      await expect(movement(recipient)).toContainText(movementAccount);

      const restored = await replicaLedger(recipient);

      expect(restored).toEqual(committed);

      await expect.poll(() => vaultConnections).toBeGreaterThan(0);

      await page.goto(workspace.href);

      await page.getByLabel('Your PIN', { exact: true }).fill(pin);

      await openPersonal(page).click();

      await expect(ledgerAccount(page, note)).toBeVisible();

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

      expect(uploads).toBe(attemptsBeforePairing + 2);
      expect(exposedSecret).toBe(false);
    } finally {
      await Promise.all([recipientContext.close(), outsiderContext.close()]);
    }
  },
);
