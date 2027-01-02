import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { localCalendarDate, personalLedgerObjectId } from '@nive/finance';
import type { BrowserContext, Page, Request } from '@playwright/test';
import { backupS3Client } from '@visomi-stack/dev-testing/s3';
import {
  dataEnvelopeSchema,
  serializeDataEnvelope,
  syncBatchSchema,
  syncProtocolOfferSchema,
  syncPushReceiptSchema,
  type DataEnvelope,
} from '@visomi-stack/shared-db';
import { Pool } from 'pg';
import { io } from 'socket.io-client';

import { authClientHeaders, expect, saveRecoveryWords, signup } from './fixtures';
import { createLedgerAccount, openPersonal, personalTopic, seedLedgerMovement, vaultSync } from './ledger';
import { expectEmptyPersonalOutbox, expectPersonalDraft } from './personal-draft';
import { encryptedLedger } from './sync-retry';

function persistenceRequestBody(request: Request): string {
  return request.url().includes('/api/vault/') ? (request.postData() ?? '') : '';
}

export async function replicaLedger(page: Page) {
  const stores = await encryptedLedger(page, 'visomi-sync:');
  const outbox = stores.find(({ store }) => store === 'outbox');
  const units = stores.flatMap(({ store, values }) =>
    store === 'units' ? values.map((value) => dataEnvelopeSchema.parse(value)) : [],
  );

  return { outbox: outbox?.values ?? [], units };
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

export async function backUpOfflineLedger(page: Page, context: BrowserContext) {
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
      .locator('[data-movement-row]')
      .filter({ has: p.getByText(movementNote, { exact: true }) });
  const pin = '048261';
  const activity = { exposedSecret: false, uploads: 0 };
  const observe = (request: Request) => {
    const payload = persistenceRequestBody(request);

    activity.exposedSecret ||= payload.includes(note) || /"048261"|"(?:pin|prf|methodId|secret)"\s*:/.test(payload);
    activity.uploads += Number(request.url().endsWith('/sync/push'));
  };

  page.on('request', observe);
  const email = await signup(page);

  await page.goto('/app/en/vault');

  const panel = page.locator('app-vault-page');

  await expect(page.getByRole('heading', { name: 'Vaults', level: 1 })).toBeVisible();

  await panel.getByRole('button', { name: 'Set up my vault' }).click();

  await panel.getByRole('button', { name: 'Use a PIN' }).click();

  await panel.getByLabel('Your PIN', { exact: true }).fill(pin);

  await panel.getByLabel('Repeat your PIN', { exact: true }).fill(pin);

  await panel.getByRole('button', { name: 'Create PIN' }).click();

  await saveRecoveryWords(page);

  const workspace = new URL(page.url());

  await openPersonal(page).click();

  await personalTopic(page, 'accounts');

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  await personalTopic(page, 'movements');

  await context.setOffline(true);

  await createLedgerAccount(page, note);

  await createLedgerAccount(page, movementAccount);

  await seedLedgerMovement(page, movementAccount, {
    kind: 'expense',
    date: localCalendarDate(),
    amountMinor: '1234',
    note: movementNote,
  });

  await personalTopic(page, 'movements');

  await expect(movement(page)).toContainText('$12.34');

  await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Waiting for backup');

  const stores = await encryptedLedger(page, 'visomi-sync:');
  const source = stores.find(({ store }) => store === 'outbox');

  expect(stores.find(({ store }) => store === 'units')?.values).toEqual([]);

  const { draft, copy } = expectPersonalDraft(source, [
    note,
    nextNote,
    offlineNote,
    movementAccount,
    movementNote,
    '"1234"',
    '12.34',
  ]);

  const attemptsBeforeUpload = activity.uploads;
  const [push] = await Promise.all([
    page.waitForResponse((candidate) => candidate.url().endsWith('/sync/push')),
    context.setOffline(false),
  ]);
  const request = push.request();
  const uploaded = syncBatchSchema.extend({ protocols: syncProtocolOfferSchema }).parse(request.postDataJSON());

  expect(uploaded.protocols).toEqual([2]);
  expect(request.postData()?.includes(copy.ciphertext)).toBe(false);
  const envelopes = uploaded.writes.map(({ envelope }) => envelope);

  expect(envelopes).toHaveLength(2);
  expect(envelopes.map(({ context: binding }) => binding.schemaVersion)).toEqual([1, 1]);
  const index = envelopes.find((envelope) => envelope.context.objectId === personalLedgerObjectId);

  expect(index?.context.revision).toBe(draft.context.revision);
  for (const envelope of envelopes) {
    expect(envelope.algorithm).toBe('A256GCM');
    expect(serializeDataEnvelope(envelope)).not.toContain(note);
  }

  expect(push.ok()).toBe(true);
  expect(activity.uploads).toBe(attemptsBeforeUpload + 1);
  const receiptBody: unknown = await push.json();
  const receipt = syncPushReceiptSchema.parse(receiptBody);

  await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

  const attemptsBeforePairing = activity.uploads;

  await expectEmptyPersonalOutbox(page);

  const committed = await replicaLedger(page);

  expect(committed.units).toHaveLength(envelopes.length);
  expect(committed.units).toEqual(expect.arrayContaining(envelopes));
  expect(committed.outbox).toEqual([]);
  const { objects, s3 } = await backupObjects(workspace.searchParams.get('scopeId')!, envelopes);

  return {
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
  };
}

export async function rejectLoginOnlyWatch(context: BrowserContext, origin: string) {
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
