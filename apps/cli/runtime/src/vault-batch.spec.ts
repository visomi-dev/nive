import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import {
  syncCheckpointMessage,
  syncPendingWriteSchema,
  syncReadSchema,
  syncWriteSchema,
  syncWriteMembers,
  vaultLocalKey,
  type DataEnvelope,
  type MembershipHead,
  type SyncEvent,
} from '@visomi-stack/shared-db';
import { replicaId, type PendingWrite, type SyncObjectWrite } from '@visomi-stack/web-frontend-db';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { newBinding, RuntimeCustody } from './vault-custody';
import { connectAgent } from './ipc-transport';
import { VaultHttpError, type VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { callVault, startVaultSocket } from './vault-socket';
import { FileVaultStorage } from './vault-storage';

it('keeps single writes readable by the previous runtime and reconciles interrupted and rejected batches', async () => {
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

        await resumed.sync();

        expect(requests).toHaveLength(3);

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

        await afterInterruption.acknowledgeDiscardedBatch(afterInterruption.discardedBatch!);

        await verifyTerminalRejections({
          resumed,
          storage: afterInterruption,
          id,
          head,
          objects: next,
          fail: (error) => {
            pushFailure = error;
          },
        });

        pushFailure = undefined;
        protocol = 1;

        await resumed.sync();

        await expect(resumed.writeObjects(head, next)).rejects.toMatchObject({ code: 'unsupported-version' });

        await expect(afterInterruption.pending(id)).resolves.toBeUndefined();

        await resumed.writeObject(head, { synthetic: 'updated' }, 2);

        await expect(resumed.readObject()).resolves.toMatchObject({ revision: 3, value: { synthetic: 'updated' } });

        protocol = 2;

        await resumed.sync();

        pushFailure = new VaultHttpError(413, 'quota_exceeded');

        await expect(resumed.writeObjects(head, next)).rejects.toThrow('sync_batch_discarded');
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

async function verifyTerminalRejections({
  resumed,
  storage,
  id,
  head,
  objects,
  fail,
}: {
  resumed: VaultLedger;
  storage: FileVaultStorage;
  id: string;
  head: MembershipHead;
  objects: SyncObjectWrite[];
  fail: (error: VaultHttpError) => void;
}) {
  for (const error of [
    new VaultHttpError(413, 'quota_exceeded'),
    new VaultHttpError(409, 'nonce_budget_exhausted'),
    new VaultHttpError(400, 'sync_protocol_unsupported'),
    new VaultHttpError(422, 'device_proof_invalid'),
  ]) {
    // A retryable outage leaves the batch queued for the next read.
    const outage = new VaultHttpError(503, 'vault_backup_unavailable');

    fail(outage);

    await expect(resumed.writeObjects(head, objects)).rejects.toBe(outage);

    await expect(storage.pending(id)).resolves.toMatchObject({ protocol: 2 });

    fail(error);

    await expect(resumed.readObject()).rejects.toThrow('sync_batch_discarded');

    await expect(storage.pending(id)).resolves.toBeUndefined();

    await expect(resumed.readObject()).resolves.toMatchObject({ revision: 2 });

    await storage.acknowledgeDiscardedBatch(storage.discardedBatch!);
  }
}

async function verifyDiscardDelivery(directory: string, origin: string, scopeId: string, signal: AbortSignal) {
  const command = { kind: 'household', scopeId, command: { kind: 'vault-status' } } as const;
  const stop = await startVaultSocket(directory, origin);

  try {
    const socket = await connectAgent(directory, signal);
    const lines = createInterface({ input: socket! });

    try {
      socket!.write(`${JSON.stringify(command)}\n`);
      const frame = await lines[Symbol.asyncIterator]().next();

      expect(JSON.parse(frame.value!)).toEqual({ discardedBatch: true });
    } finally {
      lines.close();
      socket!.destroy();
    }
  } finally {
    stop();
  }

  const restart = await startVaultSocket(directory, origin);

  try {
    await expect(callVault(directory, command, signal)).rejects.toThrow('sync_batch_discarded');

    await expect(callVault(directory, command, signal)).resolves.toEqual({ status: 'locked' });

    const storage = await FileVaultStorage.open(directory, scopeId);

    expect(storage.discardedBatch).toBeUndefined();
  } finally {
    restart();
  }
}
