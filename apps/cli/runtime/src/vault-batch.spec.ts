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
import { expect, it } from 'vitest';
import { z } from 'zod';

import { newBinding, RuntimeCustody } from './vault-custody';
import { connectAgent } from './ipc-transport';
import { VaultHttpError, type VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { callVault, startVaultSocket } from './vault-socket';
import { FileVaultStorage } from './vault-storage';

it.each(['quota', 'rollback'])('allows verified reads after %s rejects a batch', async (rejection) => {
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
  let pushFailure: VaultHttpError | undefined;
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
  const api = {
    ownerId: head.ownerId,
    origin: 'http://localhost:8080',
    csrf: 'synthetic-csrf',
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

    const reopened = await FileVaultStorage.open(directory, scope.scopeId);
    const reopenedCustody = await RuntimeCustody.open(reopened, binding, new TextEncoder().encode('024681'), signal);

    try {
      await reopenedCustody.device.unlock();

      await reopenedCustody.vault.unlock(binding);

      await expect(reopened.pending(id)).resolves.toEqual(requests[0]);

      const ledger = new VaultLedger(reopened, reopenedCustody, { head, records: [] }, api, signal);

      offline = false;

      await ledger.sync();

      expect(requests[1]).toEqual(requests[0]);

      await expect(reopened.pending(id)).resolves.toBeUndefined();

      const objects = ['Synthetic index', 'Synthetic movement block'].map((text) => ({
        objectId: crypto.randomUUID(),
        expectedRevision: 0,
        text,
      }));

      loseResponse = true;

      await expect(ledger.writeObjects(head, objects)).rejects.toThrow('synthetic_lost_response');

      await expect(reopened.pending(id)).resolves.toMatchObject({ protocol: 2 });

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

        expect(requests).toHaveLength(3);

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

        await afterInterruption.acknowledgeBatchNotice(afterInterruption.batchNotice!);

        protocol = 1;

        await resumed.sync();

        await expect(resumed.writeObjects(head, next)).rejects.toMatchObject({ code: 'unsupported-version' });

        await expect(afterInterruption.pending(id)).resolves.toBeUndefined();

        await resumed.writeObject(head, { synthetic: 'updated' }, 2);

        await expect(resumed.readObject()).resolves.toMatchObject({ revision: 3, value: { synthetic: 'updated' } });

        protocol = 2;

        await resumed.sync();

        const outage = new VaultHttpError(503, 'vault_backup_unavailable');

        pushFailure = outage;

        await expect(resumed.writeObjects(head, next)).rejects.toBe(outage);

        const queued = await afterInterruption.pending(id);

        protocol = rejection === 'quota' ? 2 : 1;
        pushFailure =
          rejection === 'quota'
            ? new VaultHttpError(413, 'quota_exceeded')
            : new VaultHttpError(400, 'sync_protocol_unsupported');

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

      await verifyDiscardDelivery(directory, api.origin, scope.scopeId, signal);
    } finally {
      reopenedCustody.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function verifyDiscardDelivery(directory: string, origin: string, scopeId: string, signal: AbortSignal) {
  const command = { kind: 'household', scopeId, command: { kind: 'vault-status' } } as const;
  const stop = await startVaultSocket(directory, origin);

  try {
    const socket = await connectAgent(directory, signal);
    const lines = createInterface({ input: socket! });

    try {
      socket!.write(`${JSON.stringify(command)}\n`);
      const frame = await lines[Symbol.asyncIterator]().next();

      expect(JSON.parse(frame.value!)).toMatchObject({ batchNotice: { code: 'sync_batch_unknown' } });
    } finally {
      lines.close();
      socket!.destroy();
    }
  } finally {
    stop();
  }

  const restart = await startVaultSocket(directory, origin);
  const client = new Client({ name: 'nive-test', version: '1.0.0' });

  try {
    const interrupted = new AbortController();

    await expect(
      callVault(directory, command, interrupted.signal, undefined, async () => {
        interrupted.abort();

        throw new Error('cancelled_before_reporting');
      }),
    ).rejects.toThrow('cancelled_before_reporting');

    const beforeReporting = await FileVaultStorage.open(directory, scopeId);

    expect(beforeReporting.batchNotice?.code).toBe('sync_batch_unknown');

    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
        env: { NIVE_RUNTIME_DIR: directory },
        stderr: 'pipe',
      }),
    );

    const tool = { name: 'nive_household_status', arguments: { scopeId } };

    await expect(client.callTool(tool)).resolves.toMatchObject({
      isError: false,
      structuredContent: { status: 'locked', notices: [{ code: 'sync_batch_unknown', message: expect.any(String) }] },
    });

    const next = await client.callTool(tool);
    const storage = await FileVaultStorage.open(directory, scopeId);

    expect(next.structuredContent).toEqual({ status: 'locked' });
    expect(storage.batchNotice).toBeUndefined();
  } finally {
    await client.close();

    restart();
  }
}
