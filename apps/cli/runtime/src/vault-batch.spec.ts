import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  syncCheckpointMessage,
  syncPendingWriteSchema,
  syncReadSchema,
  syncStateUnit,
  syncWriteSchema,
  syncWriteMembers,
  vaultLocalKey,
  type DataEnvelope,
  type MembershipHead,
  type SyncEvent,
} from '@visomi-stack/shared-db';
import { replicaId, type PendingWrite } from '@visomi-stack/web-frontend-db';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

import { financeErrors } from './finance-errors';
import { connectAgent } from './ipc-transport';
import { VaultAgent } from './vault-agent';
import { runHouseholdCommand } from './vault-cli';
import { newBinding, RuntimeCustody } from './vault-custody';
import { VaultHttpError, VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import * as membership from './vault-membership';
import type { BatchNoticeCode } from './vault-outbox';
import { callVault, startVaultSocket, type HouseholdCommand, type ReportBatch } from './vault-socket';
import { FileVaultStorage } from './vault-storage';

const scenarios = ['quota', 'rollback', 'push outage', 'already saved', 'rate limit', 'protocol 1 restart'];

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
      const report = async (code: string, acknowledge: () => Promise<void>) => {
        notices.push(code);

        await acknowledge();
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

    const previousOutbox = z.strictObject({
      write: syncWriteSchema,
      seen: z.boolean(),
      needsRebase: z.literal(true).optional(),
    });

    expect(previousOutbox.parse(snapshot.outbox)).toEqual({ write: requests[0], seen: false });

    if (scenario === 'protocol 1 restart') {
      offline = false;
      pushFailure = new VaultHttpError(503, 'vault_backup_unavailable');
      const notices: (string | undefined)[] = [];
      const message = 'Your changes are still pending. This device will try to sync them again.';
      const report: ReportBatch = async (code, acknowledge) => {
        notices.push(financeErrors.get(code));

        await acknowledge();
      };

      for (const expected of [[message], [message, message]]) {
        await withAgent(async () => {
          await expect(unlock(report)).resolves.toMatchObject({ status: 'unlocked' });

          await expect(callHousehold({ kind: 'vault-status' }, report)).resolves.toMatchObject({ status: 'unlocked' });

          const persisted = await FileVaultStorage.open(directory, scope.scopeId);
          const disk = await readFile(path, 'utf8');

          expect(notices).toEqual(expected);
          expect(persisted.batchNotice).toBeUndefined();

          await expect(persisted.pending(id)).resolves.toEqual(requests[0]);

          expect(previousOutbox.parse(JSON.parse(disk).outbox)).toEqual({
            write: requests[0],
            seen: false,
          });
        });
      }

      return;
    }

    const reopened = await FileVaultStorage.open(directory, scope.scopeId);
    const reopenedCustody = await RuntimeCustody.open(reopened, binding, new TextEncoder().encode('024681'), signal);

    try {
      await reopenedCustody.device.unlock();

      await reopenedCustody.vault.unlock(binding);

      await expect(reopened.pending(id)).resolves.toEqual(requests[0]);

      const ledger = new VaultLedger(reopened, reopenedCustody, { head, records: [] }, api, signal);

      offline = false;

      pushFailure = new TypeError('fetch failed');

      await expect(ledger.readObject()).resolves.toBeUndefined();

      await expect(reopened.pending(id)).resolves.toEqual(requests[0]);

      expect(reopened.batchNotice).toEqual({ code: 'sync_push_deferred', operationId: requests[0].operationId });

      pushFailure = undefined;

      await ledger.sync();

      expect(requests[1]).toEqual(requests[0]);
      expect(requests[2]).toEqual(requests[0]);

      await expect(reopened.pending(id)).resolves.toBeUndefined();

      expect(reopened.batchNotice).toBeUndefined();

      const objects = ['Synthetic index', 'Synthetic movement block'].map((text) => ({
        objectId: crypto.randomUUID(),
        expectedRevision: 0,
        text,
      }));

      const outage = new VaultHttpError(503, 'vault_backup_unavailable');

      if (scenario === 'rate limit') {
        pushFailure = new VaultHttpError(429, 'rate_limited');

        await expect(ledger.writeObjects(head, objects)).rejects.toBe(pushFailure);

        const queued = await reopened.pending(id);

        await withAgent(async () => {
          const report = vi.fn<ReportBatch>().mockResolvedValue(undefined);

          await expect(unlock(report)).resolves.toMatchObject({ status: 'unlocked' });

          const afterRateLimit = await FileVaultStorage.open(directory, scope.scopeId);

          expect(afterRateLimit.batchNotice).toEqual({ code: 'sync_push_deferred', operationId: queued!.operationId });
          expect(report).toHaveBeenCalledExactlyOnceWith('sync_push_deferred', expect.any(Function));

          await expect(afterRateLimit.pending(id)).resolves.toEqual(queued);

          expect(requests.at(-1)).toEqual(queued);

          pushFailure = undefined;

          await expect(callHousehold({ kind: 'vault-status' })).resolves.toMatchObject({ status: 'unlocked' });

          const recovered = await FileVaultStorage.open(directory, scope.scopeId);

          await expect(recovered.pending(id)).resolves.toBeUndefined();

          expect(recovered.batchNotice).toBeUndefined();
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

        expect(saved.batchNotice).toBeUndefined();

        return;
      }

      const afterInterruption = await FileVaultStorage.open(directory, scope.scopeId);
      const resumedCustody = await RuntimeCustody.open(
        afterInterruption,
        binding,
        new TextEncoder().encode('024681'),
        signal,
      );

      try {
        await resumedCustody.device.unlock();

        await resumedCustody.vault.unlock(binding);

        const resumed = new VaultLedger(afterInterruption, resumedCustody, { head, records: [] }, api, signal);

        await installRecovery(afterInterruption, id);

        await resumed.sync();

        expect(requests).toHaveLength(4);

        await expect(afterInterruption.pending(id)).resolves.toBeUndefined();

        expect(afterInterruption.batchNotice).toBeUndefined();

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

        await verifyDiscardDelivery(directory, api.origin, scope.scopeId, signal, { code: 'sync_batch_discarded' });

        await afterInterruption.acknowledgeBatchNotice(afterInterruption.batchNotice!);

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

        const notice = afterInterruption.batchNotice!;

        expect(notice).toMatchObject({ code: 'sync_batch_pending', operationId: queued!.operationId });

        await afterInterruption.acknowledgeBatchNotice(notice);

        const attempts = requests.length;

        await expect(resumed.readObject()).resolves.toMatchObject({ revision: 3 });

        await expect(resumed.writeObject(head, { synthetic: 'blocked' }, 3)).rejects.toThrow('sync_batch_pending');

        expect(requests).toHaveLength(attempts);
        expect(afterInterruption.batchNotice).toBeUndefined();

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

        expect(afterInterruption.batchNotice?.code).toBe('sync_batch_unknown');

        pushFailure = undefined;

        await expect(resumed.writeObject(head, { synthetic: 'after discarding' }, 4)).resolves.toBeUndefined();
      } finally {
        resumedCustody.close();
      }

      await expect(afterInterruption.pending(id)).resolves.toBeUndefined();

      for (const { objectId } of objects) {
        await expect(afterInterruption.revision(id, objectId)).resolves.toBe(1);
      }

      await verifyDiscardDelivery(directory, api.origin, scope.scopeId, signal, {
        code: 'sync_batch_unknown',
        failFirstAcknowledgment: scenario === 'rollback',
      });
    } finally {
      reopenedCustody.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

async function verifyDiscardDelivery(
  directory: string,
  origin: string,
  scopeId: string,
  signal: AbortSignal,
  { code, failFirstAcknowledgment = false }: { code: BatchNoticeCode; failFirstAcknowledgment?: boolean },
) {
  const command = { kind: 'household', scopeId, command: { kind: 'vault-status' } } as const;
  const stop = await startVaultSocket(directory, origin);

  try {
    const socket = await connectAgent(directory, signal);
    const lines = createInterface({ input: socket! });

    try {
      socket!.write(`${JSON.stringify(command)}\n`);
      const frame = await lines[Symbol.asyncIterator]().next();

      expect(JSON.parse(frame.value!)).toMatchObject({ batchNotice: { code } });
    } finally {
      lines.close();
      socket!.destroy();
    }
  } finally {
    stop();
  }

  const restart = await startVaultSocket(directory, origin);
  const client = new Client({ name: 'nive-test', version: '1.0.0' });
  const allowAcknowledgment = deferred();
  const acknowledge = FileVaultStorage.prototype.acknowledgeBatchNotice;
  const acknowledgments = vi
    .spyOn(FileVaultStorage.prototype, 'acknowledgeBatchNotice')
    .mockImplementation(async function (this: FileVaultStorage, notice) {
      await allowAcknowledgment.promise;

      await acknowledge.call(this, notice);
    });

  try {
    const interrupted = new AbortController();

    await expect(
      callVault(directory, command, interrupted.signal, undefined, async () => {
        interrupted.abort();

        throw new Error('cancelled_before_reporting');
      }),
    ).rejects.toThrow('cancelled_before_reporting');

    const beforeReporting = await FileVaultStorage.open(directory, scopeId);

    expect(beforeReporting.batchNotice?.code).toBe(code);

    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
        env: { NIVE_RUNTIME_DIR: directory },
        stderr: 'pipe',
      }),
    );

    const tool = { name: 'nive_household_status', arguments: { scopeId } };
    const withNotice = {
      isError: false,
      structuredContent: { status: 'locked', notices: [{ code, message: expect.any(String) }] },
    };

    if (code === 'sync_batch_discarded') {
      const allowReply = deferred();
      const replyReady = deferred();
      const invoke = VaultAgent.prototype.invoke;
      const agent = vi.spyOn(VaultAgent.prototype, 'invoke').mockImplementationOnce(async function (
        this: VaultAgent,
        ...args
      ) {
        const result = await invoke.call(this, ...args);

        replyReady.resolve();

        await allowReply.promise;

        return result;
      });

      try {
        const cancellation = new AbortController();
        const cancelled = expect(client.callTool(tool, undefined, { signal: cancellation.signal })).rejects.toThrow();

        await replyReady.promise;

        cancellation.abort();

        await cancelled;

        await client.ping();

        const persisted = await FileVaultStorage.open(directory, scopeId);

        expect(acknowledgments).not.toHaveBeenCalled();
        expect(persisted.batchNotice?.code).toBe(code);
      } finally {
        allowReply.resolve();
        agent.mockRestore();
      }
    }

    if (failFirstAcknowledgment) {
      acknowledgments.mockRejectedValueOnce(new Error('synthetic_ack_failure'));

      await expect(client.callTool(tool)).resolves.toMatchObject(withNotice);

      await vi.waitFor(() => expect(acknowledgments).toHaveBeenCalledTimes(1));
    }

    await expect(client.callTool(tool, undefined, { timeout: 2_000 })).resolves.toMatchObject(withNotice);

    const beforeAcknowledgment = await FileVaultStorage.open(directory, scopeId);

    expect(beforeAcknowledgment.batchNotice?.code).toBe(code);

    allowAcknowledgment.resolve();

    await vi.waitFor(async () => {
      const storage = await FileVaultStorage.open(directory, scopeId);

      expect(storage.batchNotice).toBeUndefined();
    });

    const next = await client.callTool(tool);

    expect(next.structuredContent).toEqual({ status: 'locked' });
    expect(acknowledgments).toHaveBeenCalledTimes(failFirstAcknowledgment ? 2 : 1);
  } finally {
    allowAcknowledgment.resolve();
    acknowledgments.mockRestore();

    await client.close();

    restart();
  }
}
