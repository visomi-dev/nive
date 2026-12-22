import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  addAccount,
  emptyLedger,
  LedgerUpgradeRequired,
  parseLedger,
  personalLedgerObjectId,
  postMovement,
} from '@nive/finance';
import {
  dataEnvelopeSchema,
  deviceActionSchema,
  deviceProofSchema,
  membershipPinSchema,
  membershipRecordSchema,
  signingPinSchema,
  syncCheckpointMessage,
  syncHeadSchema,
  syncPendingWriteSchema,
  syncReadSchema,
  syncStateUnit,
  syncStateUnitSchema,
  syncWriteSchema,
  syncWriteMembers,
  vaultLocalKey,
  wrappedKeySchema,
  wrappingContextSchema,
  type DataEnvelope,
  type MembershipHead,
  type SyncEvent,
} from '@visomi-stack/shared-db';
import { replicaId, type PendingWrite } from '@visomi-stack/web-frontend-db';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

import { financeErrors } from './finance-errors';
import { runHouseholdCommand } from './vault-cli';
import { newBinding, RuntimeCustody } from './vault-custody';
import { VaultHttpError, VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import * as membership from './vault-membership';
import { callVault, startVaultSocket, type HouseholdCommand, type ReportBatch } from './vault-socket';
import { FileVaultStorage } from './vault-storage';

// Snapshot schema from origin/main at ed8300b8, with its original strict object shapes.
const pinSchema = syncHeadSchema.extend({
  generation: z.number().int().positive(),
  epoch: z.number().int().positive(),
});
const enrollment = z.strictObject({
  binding: wrappingContextSchema,
  anchor: membershipPinSchema,
  initializing: z.strictObject({ primary: membershipRecordSchema, recovery: membershipRecordSchema }).optional(),
  joining: z.strictObject({ proof: deviceProofSchema, signer: signingPinSchema, r2: z.string() }).optional(),
});
const runtimeOutbox = z.strictObject({
  write: syncWriteSchema,
  seen: z.boolean(),
  needsRebase: z.literal(true).optional(),
});
const legacyOutbox = runtimeOutbox
  .extend({
    write: syncWriteSchema.extend({ authorization: deviceActionSchema.omit({ target: true }) }),
  })
  .transform(({ write, seen }) => ({
    write: { ...write, authorization: { ...write.authorization, target: write.envelope.context.target } },
    seen,
    needsRebase: true as const,
  }));
const objectFence = syncStateUnitSchema.extend({ envelope: z.null() });

const pinWrappingSchema = z.enum(['pin-only-v1', 'keychain-v2']);

const mainSnapshotSchema = z.strictObject({
  pinWrapping: pinWrappingSchema.optional(),
  version: z.literal(1),
  revoked: z.boolean(),
  enrollment: enrollment.optional(),
  keys: z.record(
    z.string(),
    z.strictObject({ envelope: wrappedKeySchema, used: z.number().int().min(0).max(1_048_576) }),
  ),
  units: z.record(z.string(), dataEnvelopeSchema),
  objects: z.record(z.string(), z.union([dataEnvelopeSchema, objectFence])),
  pin: pinSchema,
  outbox: z.union([runtimeOutbox, legacyOutbox]).optional(),
});

const scenarios = [
  'quota',
  'rollback',
  'push outage',
  'already saved',
  'protocol 1 restart',
  'discard followed by an interrupted write',
  408,
  418,
  425,
  429,
] as const;

it.each(scenarios)('reconciles pending writes after %s', async (scenario) => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-batch-'));
  const scope = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
  const head: MembershipHead = {
    ownerId: crypto.randomUUID(),
    key: { ...vaultLocalKey(scope), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const signal = new AbortController().signal;
  const events: SyncEvent[] = [];
  const requests: PendingWrite[] = [];
  let offline = true;
  let loseResponse = false;
  let protocol: 1 | 2 = 2;
  let remoteWrite: DataEnvelope | undefined;
  let pushFailure: Error | undefined;
  let interruptPush: (() => void) | undefined;
  const position = () => ({ cursor: events.length, checkpoint: events.at(-1)?.checkpoint ?? null });
  const installRecovery = async (storage: FileVaultStorage, id: string) => {
    const units = new Map(events.map(({ envelope }) => [envelope.context.objectId, syncStateUnit(envelope)]));
    const pin = await storage.pin(id);

    // Exercise the storage boundary used after SyncReplica has verified a recovery response.
    await storage.commit(id, pin, { ...position(), epoch: 1, generation: 1 }, [], {
      units: [...units.values()],
      signal,
    });
  };
  const append = (envelope: DataEnvelope) => {
    const before = position();
    const cursor = before.cursor + 1;

    expect(envelope.context.previousCheckpoint).toBe(before.checkpoint);
    const checkpoint = createHash('sha256')
      .update(syncCheckpointMessage(cursor, before.checkpoint, envelope))
      .digest('base64url');

    events.push({ cursor, checkpoint, previousCheckpoint: before.checkpoint, envelope });
  };
  const roster = {
    key: head.key,
    epoch: 1,
    phase: 'ready',
    household: true,
    membership: { ownerId: head.ownerId, records: [] },
    devices: [],
  } satisfies membership.Roster;
  const api = {
    ownerId: head.ownerId,
    origin: 'http://localhost:8080',
    csrf: 'synthetic-csrf',
    roster: async () => roster,
    async request(path: string, _signal: AbortSignal, body: unknown, _method?: string, timeoutMs?: number) {
      if (path.endsWith('/sync/pull')) {
        const request = syncReadSchema.parse(body);

        expect(request).toMatchObject({ protocols: [1, 2] });

        return {
          protocol,
          generation: 1,
          epoch: 1,
          phase: 'ready',
          writerAccepted: events.length,
          more: false,
          head: position(),
          events: events.slice(request.head.cursor),
        };
      }

      expect(path).toMatch(/\/sync\/push$/);
      const { protocols, ...payload } = body as PendingWrite & { protocols?: number[] };
      const write = syncPendingWriteSchema.parse(payload);

      requests.push(write);
      interruptPush?.();

      if (offline) {
        throw new Error('synthetic_offline');
      }

      if (write.protocol === 2) {
        expect(protocols).toEqual([2]);
        expect(timeoutMs).toBe(45_000);

        if (remoteWrite) {
          append(remoteWrite);
          remoteWrite = undefined;
        }
      }

      if (pushFailure) {
        throw pushFailure;
      }

      if (write.head.cursor !== position().cursor) {
        throw new VaultHttpError(409, 'sync_conflict');
      }

      for (const { envelope } of syncWriteMembers(write)) {
        append(envelope);
      }

      if (loseResponse) {
        throw new Error('synthetic_lost_response');
      }

      return { ...position(), protocol: write.protocol };
    },
  } as unknown as VaultHttp;

  const callHousehold = (command: HouseholdCommand['command'], report?: ReportBatch) =>
    callVault(directory, { kind: 'household', scopeId: scope.scopeId, command }, signal, undefined, report);
  const unlock = (report: ReportBatch) =>
    callHousehold({ kind: 'unlock', pin: '024681', milliseconds: 60_000 }, report);

  async function withAgent<T>(run: () => Promise<T>): Promise<T> {
    const open = vi.spyOn(VaultHttp, 'open').mockResolvedValue(api);
    const initialRoster = vi.spyOn(membership, 'initialRoster').mockResolvedValue(roster);
    const installGrants = vi.spyOn(membership, 'installGrants').mockResolvedValue({ head, records: [] });
    const stop = await startVaultSocket(directory, api.origin);

    try {
      const result = await run();

      return result;
    } finally {
      stop();
      open.mockRestore();
      initialRoster.mockRestore();
      installGrants.mockRestore();
    }
  }

  function discardFromCli(beforeDiscard?: () => void) {
    return withAgent(async () => {
      const notices: string[] = [];
      const report: ReportBatch = async (pending, acknowledge) => {
        notices.push(...pending.map(({ code }) => code));

        await acknowledge(pending.map((notice) => notice.id));
      };

      await expect(unlock(report)).resolves.toMatchObject({ status: 'unlocked' });

      await expect(callHousehold({ kind: 'vault-status' }, report)).resolves.toMatchObject({ status: 'unlocked' });

      expect(notices).toEqual(['sync_push_deferred']);

      beforeDiscard?.();
      const output = vi.fn();

      await expect(
        runHouseholdCommand(
          'discard-pending-batch',
          { scope: scope.scopeId },
          { directory, origin: api.origin, signal, output },
        ),
      ).resolves.toBe(0);

      return output;
    });
  }

  async function verifyDeferredAfterDiscard(
    afterInterruption: FileVaultStorage,
    resumedCustody: RuntimeCustody,
    resumed: VaultLedger,
    replica: string,
  ) {
    const [discard] = afterInterruption.batchNotices;
    const controller = new AbortController();
    const writer = new VaultLedger(afterInterruption, resumedCustody, { head, records: [] }, api, controller.signal);

    await writer.sync();

    pushFailure = new VaultHttpError(503, 'vault_backup_unavailable');
    interruptPush = () => controller.abort();

    await expect(writer.writeObject(head, { synthetic: 'interrupted' }, 2)).rejects.toMatchObject({
      name: 'AbortError',
    });

    interruptPush = undefined;
    const newer = await afterInterruption.pending(replica);

    await expect(resumed.readObject()).resolves.toMatchObject({ revision: 2 });

    await expect(resumed.readObject()).resolves.toMatchObject({ revision: 2 });

    const persisted = await FileVaultStorage.open(directory, scope.scopeId);
    const notices = persisted.batchNotices;

    expect(notices).toEqual([
      discard,
      { id: expect.any(String), code: 'sync_push_deferred', operationId: newer!.operationId },
    ]);
    expect(notices[0].id).not.toBe(notices[1].id);
    expect(newer?.protocol).toBe(1);

    await expect(persisted.pending(replica)).resolves.toEqual(newer);

    await withAgent(async () => {
      await expect(
        callHousehold({ kind: 'vault-status' }, async (reported, acknowledge) => {
          expect(reported).toEqual(notices);

          await acknowledge([discard.id]);
        }),
      ).resolves.toMatchObject({ status: 'locked' });
    });

    const acknowledged = await FileVaultStorage.open(directory, scope.scopeId);

    expect(acknowledged.batchNotices).toEqual([notices[1]]);
  }

  try {
    const storage = await FileVaultStorage.open(directory, scope.scopeId);
    const binding = newBinding(api, head.key);
    const pin = new TextEncoder().encode('024681');
    const id = replicaId(binding.ownerId, head.key, head.key.scope);
    const custody = await RuntimeCustody.open(storage, binding, pin, signal);

    try {
      await custody.device.unlock(true);

      await custody.vault.initialize(binding);

      await storage.setEnrollment({ binding, anchor: head.pin });

      const ledger = new VaultLedger(storage, custody, { head, records: [] }, api, signal);

      await ledger.sync();

      await expect(ledger.writeObject(head, { synthetic: true }, 0)).rejects.toThrow('synthetic_offline');
    } finally {
      custody.close();
    }

    const path = join(directory, `household-${scope.scopeId}.json`);
    const contents = await readFile(path, 'utf8');
    const snapshot = JSON.parse(contents);

    expect(mainSnapshotSchema.parse(snapshot).outbox).toEqual({ write: requests[0], seen: false });

    if (scenario === 'protocol 1 restart') {
      offline = false;
      pushFailure = new VaultHttpError(503, 'vault_backup_unavailable');
      const notices: (string | undefined)[] = [];
      const message = 'This device couldn’t sync your changes. It will retry any changes that are still pending.';
      const report: ReportBatch = async (pending, acknowledge) => {
        const disk = await readFile(path, 'utf8');
        const persisted = await FileVaultStorage.open(directory, scope.scopeId);

        expect(mainSnapshotSchema.parse(JSON.parse(disk)).outbox).toEqual({ write: requests[0], seen: false });
        expect(persisted.batchNotices).toEqual(pending);

        notices.push(...pending.map(({ code }) => financeErrors.get(code)));

        await acknowledge(pending.map((notice) => notice.id));
      };

      for (const expected of [[message], [message, message]]) {
        await withAgent(async () => {
          await expect(unlock(report)).resolves.toMatchObject({ status: 'unlocked' });

          await expect(callHousehold({ kind: 'vault-status' }, report)).resolves.toMatchObject({ status: 'unlocked' });

          const persisted = await FileVaultStorage.open(directory, scope.scopeId);
          const disk = await readFile(path, 'utf8');

          expect(notices).toEqual(expected);
          expect(persisted.batchNotices).toEqual([]);

          await expect(persisted.pending(id)).resolves.toEqual(requests[0]);

          expect(mainSnapshotSchema.parse(JSON.parse(disk)).outbox).toEqual({
            write: requests[0],
            seen: false,
          });
        });
      }

      return;
    }

    const reopened = await FileVaultStorage.open(directory, scope.scopeId);
    const reopenedCustody = await RuntimeCustody.open(reopened, binding, new TextEncoder().encode('024681'), signal);

    let resumedCustody: RuntimeCustody | undefined;

    try {
      await reopenedCustody.device.unlock();

      await reopenedCustody.vault.unlock(binding);

      await expect(reopened.pending(id)).resolves.toEqual(requests[0]);

      const ledger = new VaultLedger(reopened, reopenedCustody, { head, records: [] }, api, signal);

      offline = false;

      pushFailure = new TypeError('fetch failed');

      await expect(ledger.readObject()).resolves.toBeUndefined();

      await expect(reopened.pending(id)).resolves.toEqual(requests[0]);

      expect(reopened.batchNotices).toEqual([
        { id: expect.any(String), code: 'sync_push_deferred', operationId: requests[0].operationId },
      ]);

      pushFailure = undefined;

      await ledger.sync();

      expect(requests[1]).toEqual(requests[0]);
      expect(requests[2]).toEqual(requests[0]);

      await expect(reopened.pending(id)).resolves.toBeUndefined();

      const sidecar = await readFile(`${path}.notices`, 'utf8');

      expect(reopened.batchNotices).toEqual([]);
      expect(JSON.parse(sidecar)).toEqual([]);

      const objects = ['Synthetic index', 'Synthetic movement block'].map((text) => ({
        objectId: crypto.randomUUID(),
        expectedRevision: 0,
        text,
      }));

      const outage = new VaultHttpError(503, 'vault_backup_unavailable');

      if (typeof scenario === 'number') {
        pushFailure = new VaultHttpError(scenario);

        await expect(ledger.writeObjects(head, objects)).rejects.toBe(pushFailure);

        const queued = await reopened.pending(id);

        await withAgent(async () => {
          const report = vi.fn<ReportBatch>().mockResolvedValue(undefined);

          await expect(unlock(report)).resolves.toMatchObject({ status: 'unlocked' });

          const afterDeferredPush = await FileVaultStorage.open(directory, scope.scopeId);

          expect(afterDeferredPush.batchNotices).toEqual([
            { id: expect.any(String), code: 'sync_push_deferred', operationId: queued!.operationId },
          ]);
          expect(report).toHaveBeenCalledExactlyOnceWith(afterDeferredPush.batchNotices, expect.any(Function));

          await expect(afterDeferredPush.pending(id)).resolves.toEqual(queued);

          expect(requests.at(-1)).toEqual(queued);

          pushFailure = undefined;

          await expect(
            callHousehold({ kind: 'vault-status' }, (notices, acknowledge) =>
              acknowledge(notices.map((notice) => notice.id)),
            ),
          ).resolves.toMatchObject({ status: 'unlocked' });

          const recovered = await FileVaultStorage.open(directory, scope.scopeId);

          await expect(recovered.pending(id)).resolves.toBeUndefined();

          expect(recovered.batchNotices).toEqual([]);
        });

        return;
      }

      if (scenario === 'push outage') {
        pushFailure = outage;

        await expect(ledger.writeObjects(head, objects)).rejects.toBe(outage);

        const queued = await reopened.pending(id);

        await expect(ledger.readObject()).resolves.toMatchObject({ revision: 1, value: { synthetic: true } });

        await expect(reopened.pending(id)).resolves.toEqual(queued);

        expect(requests.at(-1)).toEqual(queued);

        const output = await discardFromCli();

        expect(output).toHaveBeenCalledExactlyOnceWith('Pending changes discarded from this device.');

        const discarded = await FileVaultStorage.open(directory, scope.scopeId);

        await expect(discarded.pending(id)).resolves.toBeUndefined();

        return;
      }

      loseResponse = true;

      await expect(ledger.writeObjects(head, objects)).rejects.toThrow('synthetic_lost_response');

      await expect(reopened.pending(id)).resolves.toMatchObject({ protocol: 2 });

      if (scenario === 'already saved') {
        // Make the accepted events visible to the discard pull after the runtime unlocks.
        const accepted = events.splice(-objects.length);

        pushFailure = outage;

        const output = await discardFromCli(() => events.push(...accepted));

        expect(output).toHaveBeenCalledExactlyOnceWith('Your pending changes were already saved.');

        const saved = await FileVaultStorage.open(directory, scope.scopeId);

        await expect(saved.pending(id)).resolves.toBeUndefined();

        expect(saved.batchNotices).toEqual([]);

        return;
      }

      const afterInterruption = await FileVaultStorage.open(directory, scope.scopeId);

      const restoredCustody = await RuntimeCustody.open(
        afterInterruption,
        binding,
        new TextEncoder().encode('024681'),
        signal,
      );

      resumedCustody = restoredCustody;

      await resumedCustody.device.unlock();

      await resumedCustody.vault.unlock(binding);

      const resumed = new VaultLedger(afterInterruption, resumedCustody, { head, records: [] }, api, signal);

      await installRecovery(afterInterruption, id);

      await resumed.sync();

      expect(requests).toHaveLength(4);

      await expect(afterInterruption.pending(id)).resolves.toBeUndefined();

      expect(afterInterruption.batchNotices).toEqual([]);

      loseResponse = false;
      const { context } = events[0].envelope;

      const concurrent = await resumedCustody.vault.encrypt(
        { ...context, previousCheckpoint: position().checkpoint, revision: 2 },
        new TextEncoder().encode(JSON.stringify({ synthetic: 'another device' })),
      );

      remoteWrite = concurrent;
      const next = objects.map((object) => ({ ...object, expectedRevision: 1 }));

      await expect(resumed.writeObjects(head, next)).rejects.toThrow('sync_batch_discarded');

      await expect(afterInterruption.pending(id)).resolves.toBeUndefined();

      await expect(resumed.readObject()).resolves.toMatchObject({
        revision: 2,
        value: { synthetic: 'another device' },
      });

      const [discard] = afterInterruption.batchNotices;

      if (scenario === 'discard followed by an interrupted write') {
        await verifyDeferredAfterDiscard(afterInterruption, resumedCustody, resumed, id);

        return;
      }

      await afterInterruption.acknowledgeBatchNotices([discard.id]);

      protocol = 1;

      await resumed.sync();

      await expect(resumed.writeObjects(head, next)).rejects.toMatchObject({ code: 'unsupported-version' });

      await expect(afterInterruption.pending(id)).resolves.toBeUndefined();

      await resumed.writeObject(head, { synthetic: 'updated' }, 2);

      await expect(resumed.readObject()).resolves.toMatchObject({ revision: 3, value: { synthetic: 'updated' } });

      protocol = 2;

      await resumed.sync();

      pushFailure = outage;

      await expect(resumed.writeObjects(head, next)).rejects.toBe(outage);

      const queued = await afterInterruption.pending(id);

      protocol = scenario === 'rollback' ? 1 : 2;
      pushFailure =
        scenario === 'rollback'
          ? new VaultHttpError(400, 'sync_protocol_unsupported')
          : new VaultHttpError(413, 'quota_exceeded');

      await expect(resumed.readObject()).resolves.toMatchObject({
        revision: 3,
        value: { synthetic: 'updated' },
      });

      await expect(afterInterruption.pending(id)).resolves.toEqual(queued);

      const [notice] = afterInterruption.batchNotices;

      expect(notice).toMatchObject({ code: 'sync_batch_pending', operationId: queued!.operationId });

      await afterInterruption.acknowledgeBatchNotices([notice.id]);

      const attempts = requests.length;

      await expect(resumed.readObject()).resolves.toMatchObject({ revision: 3 });

      await expect(resumed.writeObject(head, { synthetic: 'blocked' }, 3)).rejects.toThrow('sync_batch_pending');

      expect(requests).toHaveLength(attempts);
      expect(afterInterruption.batchNotices).toEqual([]);

      const later = await resumedCustody.vault.encrypt(
        { ...context, previousCheckpoint: position().checkpoint, revision: 4 },
        new TextEncoder().encode(JSON.stringify({ synthetic: 'another verified update' })),
      );

      append(later);

      await installRecovery(afterInterruption, id);

      await expect(resumed.readObject()).resolves.toMatchObject({
        revision: 4,
        value: { synthetic: 'another verified update' },
      });

      await expect(afterInterruption.pending(id)).resolves.toEqual(queued);

      await expect(resumed.discardPendingBatch()).resolves.toEqual({ status: 'pending_batch_discarded' });

      expect(afterInterruption.batchNotices[0]?.code).toBe('sync_batch_unknown');

      pushFailure = undefined;

      await expect(resumed.writeObject(head, { synthetic: 'after discarding' }, 4)).resolves.toBeUndefined();

      await expect(afterInterruption.pending(id)).resolves.toBeUndefined();

      for (const { objectId } of objects) {
        await expect(afterInterruption.revision(id, objectId)).resolves.toBe(1);
      }
    } finally {
      resumedCustody?.close();
      reopenedCustody.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'nive-batch-'));
  const scope = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
  const head: MembershipHead = {
    ownerId: crypto.randomUUID(),
    key: { ...vaultLocalKey(scope), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const signal = new AbortController().signal;
  const events: SyncEvent[] = [];
  const requests: PendingWrite[] = [];
  let offline = false;
  let loseResponse = false;
  const position = () => ({ cursor: events.length, checkpoint: events.at(-1)?.checkpoint ?? null });
  const api = {
    ownerId: head.ownerId,
    origin: 'http://localhost:8080',
    csrf: 'synthetic-csrf',
    async request(path: string, _signal: AbortSignal, body: unknown) {
      if (path.endsWith('/sync/pull')) {
        const request = syncReadSchema.parse(body);

        expect(request).toMatchObject({ protocols: [1, 2] });

        return {
          protocol: 2,
          generation: 1,
          epoch: 1,
          phase: 'ready',
          writerAccepted: events.length,
          more: false,
          head: position(),
          events: events.slice(request.head.cursor),
        };
      }

      expect(path).toMatch(/\/sync\/push$/);
      const { protocols, ...payload } = body as PendingWrite & { protocols?: number[] };
      const write = syncPendingWriteSchema.parse(payload);

      requests.push(write);

      if (offline) {
        throw new Error('synthetic_offline');
      }

      if (write.protocol === 2) {
        expect(protocols).toEqual([2]);
      }

      for (const { envelope } of syncWriteMembers(write)) {
        const before = position();
        const cursor = before.cursor + 1;

        expect(envelope.context.previousCheckpoint).toBe(before.checkpoint);
        const checkpoint = createHash('sha256')
          .update(syncCheckpointMessage(cursor, before.checkpoint, envelope))
          .digest('base64url');

        events.push({ cursor, checkpoint, previousCheckpoint: before.checkpoint, envelope });
      }

      if (loseResponse) {
        throw new Error('synthetic_lost_response');
      }

      return { ...position(), protocol: write.protocol };
    },
  } as unknown as VaultHttp;

  return {
    directory,
    scope,
    head,
    signal,
    api,
    requests,
    setOffline: (value: boolean) => {
      offline = value;
    },
    loseResponse: () => {
      loseResponse = true;
    },
  };
}


it('reads v2 and migrates the first personal edit to v5 with independently recoverable blocks', async () => {
  const { directory, head, signal, api, requests } = await fixture();
  const binding = newBinding(api, head.key);
  const storage = await FileVaultStorage.open(directory);
  const custody = await RuntimeCustody.open(storage, binding, new TextEncoder().encode('024681'), signal);

  try {
    await custody.device.unlock(true);

    await custody.vault.initialize(binding);

    await storage.setEnrollment({ binding, anchor: head.pin });

    const store = new VaultLedger(storage, custody, { head, records: [] }, api, signal);
    const accountId = crypto.randomUUID();
    const base = addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });
    const post = (ledger: typeof base, date: string) =>
      postMovement(ledger, crypto.randomUUID(), {
        accountId,
        kind: 'expense',
        amountMinor: '50',
        note: 'Synthetic',
        date,
      });
    const v2 = post(base, '2026-01-01');

    await store.sync();

    await store.writeObjects(head, [
      { objectId: personalLedgerObjectId, expectedRevision: 0, text: JSON.stringify(v2) },
    ]);

    await expect(store.read()).resolves.toEqual(v2);

    expect(requests).toHaveLength(1);

    const updated = post(v2, '2026-02-01');

    await store.writeObject(head, updated, 1);

    expect(
      syncWriteMembers(requests[1])
        .map(({ envelope }) => envelope.context.objectId)
        .at(-1),
    ).toBe(personalLedgerObjectId);
    expect(syncWriteMembers(requests[1])).toHaveLength(3);

    const index = await storage.unit(replicaId(binding.ownerId, head.key, head.key.scope), personalLedgerObjectId);
    const bytes = await custody.vault.decrypt(index!.context, index!);

    try {
      const value = JSON.parse(new TextDecoder().decode(bytes));

      expect(value.version).toBe(5);
      expect(value.blocks).toHaveLength(2);
      expect(() => parseLedger(value)).toThrow(LedgerUpgradeRequired);
    } finally {
      bytes.fill(0);
    }

    const reopened = await FileVaultStorage.open(directory);
    const reopenedCustody = await RuntimeCustody.open(reopened, binding, new TextEncoder().encode('024681'), signal);

    try {
      await reopenedCustody.device.unlock();

      await reopenedCustody.vault.unlock(binding);

      const reader = new VaultLedger(reopened, reopenedCustody, { head, records: [] }, api, signal);

      await expect(reader.readObject()).resolves.toEqual({ revision: 2, value: updated });
    } finally {
      reopenedCustody.close();
    }
  } finally {
    custody.close();

    await rm(directory, { recursive: true, force: true });
  }
});
