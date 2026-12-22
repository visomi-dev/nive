import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

import { financeErrors, financeInput, InvalidFinanceInput } from './finance-errors';
import { authenticateServer } from './ipc-handshake';
import { ensureIpcIdentity } from './ipc-identity';
import * as ipcTransport from './ipc-transport';
import { NoticeTransport } from './notice-transport';
import { reportCliBatchNotice } from './vault-cli';
import { callVault, type ReportBatch } from './vault-socket';

async function startTestAgent(directory: string, reply: (request: unknown) => object[] | undefined) {
  const identity = await ensureIpcIdentity(directory);
  const server = createServer((socket) => {
    socket.on('error', () => undefined);

    void authenticateServer(socket, identity.secret)
      .then(async () => {
        const lines = createInterface({ input: socket });

        for await (const line of lines) {
          const frames = reply(JSON.parse(line));

          if (!frames) {
            socket.destroy();
          } else if (frames.length) {
            socket.end(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''));
          }

          break;
        }
      })
      .catch(() => socket.destroy());
  });

  await ipcTransport.listenForAgent(server, ipcTransport.socketPath(directory), identity);

  return () => {
    server.close();
    identity.secret.fill(0);
  };
}

it('retries a 0.1.1 agent request once after rejection at the root discriminator', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-notice-legacy-'));
  const signal = new AbortController().signal;
  const report = vi.fn<ReportBatch>();
  const command = { kind: 'unlock', pin: '024681', milliseconds: 60_000 } as const;
  // The unlock and status entries of origin/main's vaultCommand, validated before dispatch.
  const mainRequest = z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('unlock'),
      pin: z.string().regex(/^\d{6}$/),
      milliseconds: z.number().int().min(1000).max(3_600_000),
    }),
    z.strictObject({ kind: z.literal('vault-status') }),
  ]);
  const execute = vi.fn<(input: z.infer<typeof mainRequest>) => { status: string }>(() => ({ status: 'unlocked' }));
  const reply = vi.fn((request: unknown) => {
    try {
      return [execute(financeInput(mainRequest, request))];
    } catch (error) {
      if (error instanceof InvalidFinanceInput) {
        return [{ error: 'invalid_input', field: error.field }];
      }

      throw error;
    }
  });
  const stop = await startTestAgent(directory, reply);

  try {
    const request = { ...command };

    await expect(callVault(directory, request, signal, undefined, report)).resolves.toEqual({ status: 'unlocked' });

    expect(reply.mock.calls).toEqual([[{ acceptBatchNotices: true, command }], [command]]);
    expect(execute).toHaveBeenCalledExactlyOnceWith(command);
    expect(request.pin).toBe('');
    expect(report).not.toHaveBeenCalled();
  } finally {
    stop();

    await rm(directory, { recursive: true, force: true });
  }
});

it('preserves the CLI result and redelivers the notice when its acknowledgment socket drops', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-notice-drop-'));
  const signal = new AbortController().signal;
  const notice = { id: crypto.randomUUID(), operationId: crypto.randomUUID(), code: 'sync_batch_discarded' };
  const command = { kind: 'discard-pending-batch' } as const;
  const result = { status: 'pending_batch_discarded' };
  const reply = vi.fn((request: unknown) => {
    if (z.object({ kind: z.literal('acknowledge-batch-notices') }).safeParse(request).success) {
      return undefined;
    }

    return [{ batchNotices: [notice] }, result];
  });
  const stop = await startTestAgent(directory, reply);
  const stderr = vi.spyOn(process.stderr, 'write');

  try {
    await expect(callVault(directory, command, signal, undefined, reportCliBatchNotice())).resolves.toEqual(result);

    expect(reply.mock.calls).toEqual([
      [{ acceptBatchNotices: true, command }],
      [{ kind: 'acknowledge-batch-notices', ids: [notice.id] }],
    ]);

    const report = vi.fn<ReportBatch>();

    await callVault(directory, { kind: 'vault-status' }, signal, undefined, report);

    expect(report).toHaveBeenCalledExactlyOnceWith([notice], expect.any(Function));
    expect(stderr).toHaveBeenCalledWith(`${financeErrors.get(notice.code)}\n`, expect.any(Function));
  } finally {
    stderr.mockRestore();
    stop();

    await rm(directory, { recursive: true, force: true });
  }
});

const clients = ['CLI', 'MCP'] as const;
const scenarios = ['slow connection', 'stalled connection', 'stalled reply'] as const;

it.each(clients.flatMap((client) => scenarios.map((scenario) => ({ client, scenario }))))(
  '$client handles a $scenario during notice acknowledgment',
  async ({ client, scenario }) => {
    const directory = await mkdtemp(join(tmpdir(), 'nive-notice-timeout-'));
    const signal = new AbortController().signal;
    const result = { status: 'locked' };
    const notice = { id: crypto.randomUUID(), operationId: crypto.randomUUID(), code: 'sync_batch_discarded' };
    let startAck!: () => void;
    const ackStarted = new Promise<void>((resolve) => {
      startAck = resolve;
    });
    let pending = true;
    const stop = await startTestAgent(directory, (request) => {
      if (
        z
          .object({ kind: z.literal('acknowledge-batch-notices'), ids: z.tuple([z.literal(notice.id)]) })
          .safeParse(request).success
      ) {
        startAck();

        if (scenario === 'slow connection') {
          pending = false;

          return [{ status: 'acknowledged' }];
        }

        return [];
      }

      return pending ? [{ batchNotices: [notice] }, result] : [result];
    });
    let startConnecting!: (signal: AbortSignal) => void;
    const connecting = new Promise<AbortSignal>((resolve) => {
      startConnecting = resolve;
    });
    let allowConnect!: () => void;
    const connectAllowed = new Promise<void>((resolve) => {
      allowConnect = resolve;
    });
    const connectAgent = ipcTransport.connectAgent;
    const connect = vi
      .spyOn(ipcTransport, 'connectAgent')
      .mockImplementationOnce(connectAgent)
      .mockImplementationOnce(async (path, connectionSignal, deadline) => {
        startConnecting(connectionSignal);

        await connectAllowed;

        connectionSignal.throwIfAborted();

        return connectAgent(path, connectionSignal, deadline);
      });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = new NoticeTransport(stdin, stdout);
    const command = { kind: 'vault-status' } as const;
    const report = vi.fn<ReportBatch>();
    const tool = (id: number) =>
      stdin.write(
        serializeMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'nive_vault_status' } }),
      );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      let reply: Promise<unknown>;

      if (client === 'CLI') {
        reply = callVault(directory, command, signal, undefined, reportCliBatchNotice());
      } else {
        await transport.start();

        tool(1);

        await callVault(directory, command, signal, undefined, async (_notices, acknowledge) => {
          transport.trackReply(1, [() => acknowledge([notice.id], signal)]);
        });

        await transport.send({ jsonrpc: '2.0', id: 1, result });

        tool(2);
        reply = transport.waitForAcknowledgments().then(() => callVault(directory, command, signal, undefined, report));
      }

      const completed = vi.fn();

      void reply.then(completed, completed);

      const ackSignal = await connecting;

      if (scenario === 'stalled connection') {
        await vi.advanceTimersByTimeAsync(9_999);

        expect(completed).not.toHaveBeenCalled();
        expect(ackSignal.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(1);

        expect(ackSignal.aborted).toBe(true);
      } else {
        await vi.advanceTimersByTimeAsync(9_500);

        expect(completed).not.toHaveBeenCalled();
        expect(ackSignal.aborted).toBe(false);

        allowConnect();

        await ackStarted;

        if (scenario === 'stalled reply') {
          await vi.advanceTimersByTimeAsync(999);

          expect(completed).not.toHaveBeenCalled();
          expect(ackSignal.aborted).toBe(false);

          await vi.advanceTimersByTimeAsync(1);

          expect(ackSignal.aborted).toBe(true);
        }
      }

      await expect(reply).resolves.toEqual(result);

      if (client === 'CLI') {
        await callVault(directory, command, signal, undefined, report);
      }

      if (scenario === 'slow connection') {
        expect(report).not.toHaveBeenCalled();
      } else {
        expect(report).toHaveBeenCalledExactlyOnceWith([notice], expect.any(Function));
      }
    } finally {
      allowConnect();
      connect.mockRestore();
      vi.useRealTimers();

      await transport.close();

      stdin.destroy();
      stdout.end();
      stop();

      await rm(directory, { recursive: true, force: true });
    }
  },
);
