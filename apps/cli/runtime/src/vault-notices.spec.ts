import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createOperationId, syncBatchSchema, syncWriteSchema, vaultLocalKey } from '@visomi-stack/shared-db';
import { createPinMethodId, encodeBytes, replicaId, WebCryptoCipher } from '@visomi-stack/web-frontend-db';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

import { financeErrors } from './finance-errors';
import { financeReply } from './finance-protocol';
import { householdReply, householdReview } from './household-protocol';
import { connectAgent } from './ipc-transport';
import { NoticeTransport } from './notice-transport';
import { writePrivateFile } from './private-path';
import { VaultAgent } from './vault-agent';
import { runHouseholdCommand, runVaultCommand } from './vault-cli';
import { addBatchNotice, maxBatchNotices, type BatchNotice, type BatchNoticeCode } from './vault-outbox';
import { initialSnapshot, pinWrappingSchema } from './vault-snapshot';
import { callVault, startVaultSocket } from './vault-socket';
import { FileVaultStorage } from './vault-storage';

// Reply schema from origin/main at ed8300b8.
const mainReplySchema = z.union([
  z.strictObject({
    notice: z.union([
      z.strictObject({ pairingCode: z.string().regex(/^\d{8}$/), reviewUrl: z.url() }),
      z.strictObject({ recoverySaved: z.literal(true), passphrase: z.string().regex(/^[a-z-]+(?: [a-z-]+){5}$/) }),
      z.strictObject({ approvalDigest: z.hash('sha256'), householdReview: householdReview.optional() }),
    ]),
  }),
  z.strictObject({ error: z.string(), field: z.string().optional() }),
  financeReply,
  householdReply,
  z.strictObject({
    status: z.string(),
    accounts: z.number().optional(),
    transactions: z.number().optional(),
    budgets: z.number().optional(),
    pinWrapping: pinWrappingSchema.optional(),
  }),
]);

async function openNoticeFixture(directory: string, scopeId?: string) {
  const key = {
    ...vaultLocalKey({ tenantId: crypto.randomUUID(), scopeId: scopeId ?? crypto.randomUUID() }),
    generation: 1,
  };
  const binding = {
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: 'https://nive.example.test',
    key,
    method: 'pin-argon2id' as const,
    methodId: createPinMethodId(crypto),
  };
  const cipher = new WebCryptoCipher(crypto);
  const dataKey = await cipher.importDataKey(new Uint8Array(32).fill(7));
  const envelope = await cipher.seal(
    dataKey,
    {
      key,
      target: key.scope,
      kind: 'record',
      schemaVersion: 1,
      revision: 1,
      previousCheckpoint: null,
      objectId: crypto.randomUUID(),
    },
    new TextEncoder().encode('Synthetic ledger data'),
  );
  const operationId = createOperationId(crypto);
  const write = syncWriteSchema.parse({
    protocol: 1,
    operationId,
    head: { cursor: 0, checkpoint: null },
    envelope,
    expectedRevision: 0,
    authorization: {
      key,
      target: key.scope,
      deviceId: binding.deviceId,
      operationId,
      epoch: 1,
      action: 'sync',
      bodyHash: encodeBytes(new Uint8Array(32)),
      signature: encodeBytes(new Uint8Array(64)),
    },
  });
  const storage = await FileVaultStorage.open(directory, scopeId);

  await storage.setEnrollment({ binding, anchor: { epoch: 1, checkpoint: encodeBytes(new Uint8Array(32)) } });

  return { storage, write, id: replicaId(binding.ownerId, key, key.scope) };
}

it('removes a deferred notice when its protocol-1 write is discarded', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-notice-discard-'));

  try {
    const { storage, write, id } = await openNoticeFixture(directory);

    await storage.enqueue(id, write);

    await storage.recordDeferredPush(id, write.operationId);

    expect(storage.batchNotices).toMatchObject([{ code: 'sync_push_deferred', operationId: write.operationId }]);

    await storage.resolve(id, write.operationId, null);

    const sidecar = await readFile(join(directory, 'vault.json.notices'), 'utf8');

    expect(storage.batchNotices).toEqual([]);
    expect(JSON.parse(sidecar)).toEqual([]);

    await expect(storage.pending(id)).resolves.toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('hides a persisted discard notice until its matching outbox entry is gone', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-notice-interrupted-discard-'));
  const stderr = vi.spyOn(process.stderr, 'write');

  try {
    const { storage, write, id } = await openNoticeFixture(directory);
    const { envelope, expectedRevision, ...request } = write;
    const batch = syncBatchSchema.parse({ ...request, protocol: 2, writes: [{ envelope, expectedRevision }] });
    const code = 'sync_batch_discarded';
    const notice = { id: crypto.randomUUID(), operationId: write.operationId, code };
    const snapshot = join(directory, 'vault.json');
    const resolvedSnapshot = join(directory, 'resolved.vault');
    const status = () =>
      runVaultCommand(
        'vault-status',
        {},
        {
          directory,
          origin: 'http://localhost:8080',
          signal: new AbortController().signal,
          output: vi.fn(),
        },
      );

    const resolved = await readFile(snapshot);

    await writePrivateFile(resolvedSnapshot, resolved);

    await storage.enqueue(id, batch);

    // Simulate stopping after the sidecar rename and before the snapshot rename.
    await writePrivateFile(join(directory, 'vault.json.notices'), JSON.stringify([notice]));

    await expect(status()).resolves.toBe(0);

    expect(stderr).not.toHaveBeenCalledWith(`${financeErrors.get(code)}\n`, expect.any(Function));

    const reopened = await FileVaultStorage.open(directory);

    await expect(reopened.pending(id)).resolves.toEqual(batch);

    await rename(resolvedSnapshot, snapshot);

    await expect(status()).resolves.toBe(0);

    expect(stderr).toHaveBeenCalledWith(`${financeErrors.get(code)}\n`, expect.any(Function));
  } finally {
    stderr.mockRestore();

    await rm(directory, { recursive: true, force: true });
  }
});

it('redelivers a discard notice after an interrupted snapshot update and household revocation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-revoked-discard-'));
  const scopeId = crypto.randomUUID();

  try {
    const { storage, write, id } = await openNoticeFixture(directory, scopeId);
    const { envelope, expectedRevision, ...request } = write;
    const batch = syncBatchSchema.parse({ ...request, protocol: 2, writes: [{ envelope, expectedRevision }] });
    const notice = { id: crypto.randomUUID(), operationId: write.operationId, code: 'sync_batch_discarded' };

    await storage.enqueue(id, batch);

    // The sidecar was persisted before the process could remove the batch from the snapshot.
    await writePrivateFile(join(directory, `household-${scopeId}.json.notices`), JSON.stringify([notice]));

    const reopened = await FileVaultStorage.open(directory, scopeId);

    await expect(reopened.pending(id)).resolves.toEqual(batch);

    expect(reopened.batchNotices).toEqual([]);

    await reopened.reset(true);

    const revoked = await FileVaultStorage.open(directory, scopeId);

    expect(revoked.revoked).toBe(true);
    expect(revoked.batchNotices).toEqual([notice]);

    await revoked.acknowledgeBatchNotices([notice.id]);

    const acknowledged = await FileVaultStorage.open(directory, scopeId);

    expect(acknowledged.batchNotices).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(['obsolete', 'discarded', 'unknown'] as const)(
  'enqueues a write with %s notices at capacity when safe',
  async (scenario) => {
    const directory = await mkdtemp(join(tmpdir(), 'nive-notice-capacity-'));

    try {
      const { write, id } = await openNoticeFixture(directory);
      const code = (index: number): BatchNoticeCode => {
        if (scenario === 'obsolete') {
          return 'sync_push_deferred';
        }

        return scenario === 'discarded' && index >= 1 && index <= 4 ? 'sync_batch_discarded' : 'sync_batch_unknown';
      };
      const notices = Array.from({ length: maxBatchNotices }, (_, index) => ({
        code: code(index),
        id: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
      }));
      const path = join(directory, 'vault.json.notices');

      await writePrivateFile(path, JSON.stringify(notices));

      const storage = await FileVaultStorage.open(directory);

      if (scenario === 'obsolete') {
        await storage.enqueue(id, write);

        await expect(storage.pending(id)).resolves.toEqual(write);
      } else {
        await expect(storage.enqueue(id, write)).rejects.toThrow('sync_notices_full');

        await expect(storage.pending(id)).resolves.toBeUndefined();
      }

      const sidecar = await readFile(path, 'utf8');

      expect(JSON.parse(sidecar)).toEqual(scenario === 'obsolete' ? [] : notices);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.each(['sync_batch_discarded', 'sync_batch_unknown'] as const)(
  'redelivers %s until a follow-up MCP tool call',
  async (code) => {
    const directory = await mkdtemp(join(tmpdir(), 'nive-notice-'));
    const scopeId = crypto.randomUUID();
    const operationId = crypto.randomUUID();
    const notices = [
      { id: crypto.randomUUID(), code, operationId },
      { id: crypto.randomUUID(), code, operationId: crypto.randomUUID() },
    ];

    try {
      await writePrivateFile(join(directory, `household-${scopeId}.json.notices`), JSON.stringify(notices));

      await verifyDiscardDelivery(directory, 'http://localhost:8080', scopeId, new AbortController().signal, {
        code,
        failFirstAcknowledgment: code === 'sync_batch_unknown',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it('acknowledges a reply only on a tool call received after stdout completes its write', async () => {
  const stdin = new PassThrough();
  const allowWrite = deferred();
  const stdout = new Writable({
    write(_chunk, _encoding, callback) {
      void allowWrite.promise.then(() => callback());
    },
  });
  const transport = new NoticeTransport(stdin, stdout);
  const acknowledge = vi.fn(async () => undefined);
  const receive = (message: JSONRPCMessage) => stdin.write(serializeMessage(message));
  const tool = (id: number) =>
    receive({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'nive_household_status' } });

  await transport.start();

  try {
    tool(0);
    transport.trackReply(0, [acknowledge]);
    const sent = transport.send({ jsonrpc: '2.0', id: 0, result: {} });

    // This small reply fits below the high-water mark, with its write still pending.
    expect(stdout.writableNeedDrain).toBe(false);

    await Promise.resolve();

    tool(1);

    await transport.waitForAcknowledgments();

    expect(acknowledge).not.toHaveBeenCalled();

    allowWrite.resolve();

    await sent;

    receive({ jsonrpc: '2.0', id: 2, method: 'ping' });
    receive({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    receive({ jsonrpc: '2.0', method: 'notifications/initialized' });

    await transport.waitForAcknowledgments();

    expect(acknowledge).not.toHaveBeenCalled();

    tool(4);

    await transport.waitForAcknowledgments();

    expect(acknowledge).toHaveBeenCalledOnce();
  } finally {
    allowWrite.resolve();

    await transport.close();

    stdin.destroy();
    stdout.end();
  }
});

it.each(['personal', 'household'] as const)('shows pending notices in %s CLI status without an agent', async (kind) => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-notice-status-'));
  const scopeId = kind === 'household' ? crypto.randomUUID() : undefined;
  const path = join(directory, scopeId ? `household-${scopeId}.json` : 'vault.json');
  const code = 'sync_batch_discarded';
  const notices = [{ id: crypto.randomUUID(), operationId: crypto.randomUUID(), code }];
  const terminal = {
    directory,
    origin: 'http://localhost:8080',
    signal: new AbortController().signal,
    output: vi.fn(),
  };
  const stderr = vi.spyOn(process.stderr, 'write');

  try {
    await writePrivateFile(path, JSON.stringify(initialSnapshot()));

    await writePrivateFile(`${path}.notices`, JSON.stringify(notices));

    await expect(
      scopeId
        ? runHouseholdCommand('status', { scope: scopeId }, terminal)
        : runVaultCommand('vault-status', {}, terminal),
    ).resolves.toBe(0);

    const saved = await FileVaultStorage.open(directory, scopeId);

    expect(stderr).toHaveBeenCalledWith(`${financeErrors.get(code)}\n`, expect.any(Function));
    expect(saved.batchNotices).toEqual(notices);
  } finally {
    stderr.mockRestore();

    await rm(directory, { recursive: true, force: true });
  }
});

it('sends the 0.1.1 frame sequence for a status request without notice opt-in', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-notice-legacy-'));
  const scopeId = crypto.randomUUID();
  const notices = [{ id: crypto.randomUUID(), operationId: crypto.randomUUID(), code: 'sync_batch_discarded' }];
  let stop: (() => void) | undefined;

  try {
    await writePrivateFile(join(directory, `household-${scopeId}.json.notices`), JSON.stringify(notices));

    const closeAgent = await startVaultSocket(directory, 'http://localhost:8080');

    stop = closeAgent;

    const socket = await connectAgent(directory, new AbortController().signal);
    const lines = createInterface({ input: socket! });
    const frames: z.infer<typeof mainReplySchema>[] = [];
    const command = { kind: 'household', scopeId, command: { kind: 'vault-status' } };

    socket!.write(`${JSON.stringify(command)}\n`);

    for await (const line of lines) {
      frames.push(mainReplySchema.parse(JSON.parse(line)));
    }

    const saved = await FileVaultStorage.open(directory, scopeId);

    expect(frames).toEqual([{ status: 'not_enrolled' }]);
    expect(saved.batchNotices).toEqual(notices);
  } finally {
    stop?.();

    await rm(directory, { recursive: true, force: true });
  }
});

it('preserves every unresolved notice at capacity', () => {
  const notices: BatchNotice[] = [];

  for (let index = 0; index < maxBatchNotices; index += 1) {
    addBatchNotice(notices, crypto.randomUUID(), 'sync_batch_unknown');
  }

  const full = [...notices];

  addBatchNotice(notices, full[0].operationId, full[0].code);
  expect(() => addBatchNotice(notices, crypto.randomUUID(), 'sync_push_deferred')).toThrow('sync_notices_full');
  expect(notices).toEqual(full);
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
      socket!.write(`${JSON.stringify({ acceptBatchNotices: true, command })}\n`);
      const frame = await lines[Symbol.asyncIterator]().next();

      expect(JSON.parse(frame.value!)).toMatchObject({ batchNotices: [{ code }, { code }] });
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
  const acknowledge = FileVaultStorage.prototype.acknowledgeBatchNotices;
  const acknowledgments = vi
    .spyOn(FileVaultStorage.prototype, 'acknowledgeBatchNotices')
    .mockImplementation(async function (this: FileVaultStorage, ids) {
      await allowAcknowledgment.promise;

      await acknowledge.call(this, ids);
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

    const notices = beforeReporting.batchNotices;

    expect(notices.map((notice) => notice.code)).toEqual([code, code]);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
      env: { NIVE_RUNTIME_DIR: directory },
      stderr: 'pipe',
    });

    await client.connect(transport);

    const tool = { name: 'nive_household_status', arguments: { scopeId } };
    const withNotice = {
      isError: false,
      structuredContent: {
        status: 'not_enrolled',
        notices: notices.map(({ id }) => ({ id, code, message: expect.any(String) })),
      },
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
        const discardedReply = deferred();
        const receive = transport.onmessage;

        transport.onmessage = (message) => {
          if ('result' in message && message.id === 0) {
            expect(message.result).toMatchObject(withNotice);
            discardedReply.resolve();
          } else {
            receive?.(message);
          }
        };

        await transport.send({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: tool });

        await replyReady.promise;

        await transport.send({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 0 },
        });

        await client.ping();

        allowReply.resolve();

        await discardedReply.promise;

        await client.ping();

        const persisted = await FileVaultStorage.open(directory, scopeId);

        expect(acknowledgments).not.toHaveBeenCalled();
        expect(persisted.batchNotices).toEqual(notices);
      } finally {
        allowReply.resolve();
        agent.mockRestore();
      }
    }

    if (failFirstAcknowledgment) {
      acknowledgments.mockRejectedValueOnce(new Error('synthetic_ack_failure'));

      await expect(client.callTool(tool)).resolves.toMatchObject(withNotice);

      expect(acknowledgments).not.toHaveBeenCalled();
    }

    await expect(client.callTool(tool, undefined, { timeout: 2_000 })).resolves.toMatchObject(withNotice);

    await client.ping();

    await client.listTools();

    const beforeAcknowledgment = await FileVaultStorage.open(directory, scopeId);

    expect(beforeAcknowledgment.batchNotices).toEqual(notices);
    expect(acknowledgments).toHaveBeenCalledTimes(failFirstAcknowledgment ? 1 : 0);

    // Release the fixture before starting the real IPC acknowledgment deadline.
    allowAcknowledgment.resolve();

    const result = await client.callTool(tool);
    const saved = await FileVaultStorage.open(directory, scopeId);

    expect(acknowledgments).toHaveBeenCalledTimes(failFirstAcknowledgment ? 2 : 1);
    expect(acknowledgments).toHaveBeenLastCalledWith(notices.map(({ id }) => id));
    expect(result.structuredContent).toEqual({ status: 'not_enrolled' });
    expect(saved.batchNotices).toEqual([]);
  } finally {
    allowAcknowledgment.resolve();
    acknowledgments.mockRestore();

    await client.close();

    restart();
  }
}
