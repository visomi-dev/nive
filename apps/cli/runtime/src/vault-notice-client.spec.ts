import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { HouseholdCapacityError } from '@nive/household';
import { serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

import { financeErrors, financeInput, InvalidFinanceInput, ledgerUpgradeMessage } from './finance-errors';
import { runFinanceTool } from './finance-mcp';
import { runHouseholdLedgerCommand } from './household-cli';
import { runHouseholdTool } from './household-mcp';
import { authenticateServer } from './ipc-handshake';
import { ensureIpcIdentity } from './ipc-identity';
import * as ipcTransport from './ipc-transport';
import { NoticeTransport } from './notice-transport';
import { VaultAgent } from './vault-agent';
import { reportCliBatchNotice } from './vault-cli';
import { callVault, startVaultSocket, type ReportBatch } from './vault-socket';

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

it('uses the update message when the running agent is too old for a purchase read', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-compare-legacy-'));
  const signal = new AbortController().signal;
  const purchaseId = crypto.randomUUID();
  const oldEnvelope = z.strictObject({
    acceptBatchNotices: z.literal(true),
    acceptHouseholdCapacity: z.literal(true).optional(),
    command: z.unknown(),
  });
  const reply = vi.fn((request: unknown) => {
    expect(oldEnvelope.safeParse(request).success).toBe(false);

    return [{ error: 'invalid_input', field: 'kind' }];
  });
  const stop = await startTestAgent(directory, reply);
  const error = { error: 'ledger_upgrade_required', message: ledgerUpgradeMessage };

  try {
    await expect(
      runFinanceTool('nive_shopping_comparison', { movementId: purchaseId }, directory, signal),
    ).resolves.toEqual(error);

    const client = { getClientCapabilities: vi.fn(), elicitInput: vi.fn() };

    await expect(
      runHouseholdTool('nive_household_shopping_comparison', { expenseId: purchaseId }, client, directory, {
        requestId: 1,
        signal,
      }),
    ).resolves.toEqual(error);

    expect(reply).toHaveBeenCalledTimes(2);
  } finally {
    stop();

    await rm(directory, { recursive: true, force: true });
  }
});

it('sends an error understood by older clients before returning a new purchase reply', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-compare-new-'));
  const signal = new AbortController().signal;
  const stop = await startVaultSocket(directory, 'https://nive.example.test');
  const purchaseId = crypto.randomUUID();

  try {
    const commands = [
      { kind: 'finance-read', read: { query: 'shopping-comparison', movementId: purchaseId } },
      {
        kind: 'household',
        command: { kind: 'household-read', read: { query: 'shopping-comparison', expenseId: purchaseId } },
      },
    ];

    for (const command of commands) {
      const socket = await ipcTransport.connectAgent(directory, signal);
      const frames = ipcTransport.frames(socket!);

      try {
        const request = command.kind === 'household' ? { acceptBatchNotices: true, command } : command;

        await ipcTransport.sendMessage(socket!, request);

        const frame = await frames.next();

        expect(frame.value).toEqual({ error: 'ledger_upgrade_required' });
      } finally {
        socket?.destroy();

        await frames.return(undefined);
      }
    }

    await expect(callVault(directory, { kind: 'vault-status' }, signal)).resolves.toEqual({ status: 'not_enrolled' });
  } finally {
    stop();

    await rm(directory, { recursive: true, force: true });
  }
});

it('does not replay a command after an old agent rejects the request frame', async () => {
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

    await expect(callVault(directory, request, signal, undefined, report)).rejects.toThrow();

    expect(reply.mock.calls).toEqual([[{ acceptBatchNotices: true, command }]]);
    expect(execute).not.toHaveBeenCalled();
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

it.each([
  {
    locale: 'en-US',
    notice: 'You’ve used 399 of 400 expense slots. Voided expenses still count.',
    full: 'You’ve reached the limit of 400 contributions. Keep a separate list of new contributions for now.',
    batch:
      'Expenses\nThis plan exceeds the Household limit. Save up to 1 of this type and keep a separate list for the rest.',
  },
  {
    locale: 'es-MX',
    notice: 'Has registrado 399 de 400 gastos. Los gastos anulados también cuentan.',
    full: 'Llegaste al límite de 400 aportaciones. Por ahora, anota las aportaciones nuevas en una lista aparte.',
    batch:
      'Gastos\nEste plan supera el límite del Hogar. Guarda hasta 1 de este tipo y anota el resto en una lista aparte.',
  },
])('returns localized Household capacity over IPC in $locale', async ({ locale, notice, full, batch }) => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-cap-'));
  const scopeId = crypto.randomUUID();
  const signal = new AbortController().signal;
  const expense = { kind: 'expense', used: 399, limit: 400, remaining: 1 } as const;
  const contribution = { kind: 'contribution', used: 400, limit: 400, remaining: 0 } as const;
  const month = {
    status: 'ok',
    data: {
      month: '2026-01',
      currency: 'MXN',
      totals: { spentMinor: '0', contributedMinor: '0', members: [] },
      expenses: [],
      contributions: [],
      capacity: [expense],
    },
  };
  const invoke = vi.spyOn(VaultAgent.prototype, 'invoke').mockImplementation(async (input) => {
    if (input && typeof input === 'object' && 'operations' in input) {
      if (Array.isArray(input.operations) && input.operations.length > 1) {
        throw new HouseholdCapacityError('household_batch_capacity', [expense]);
      }

      throw new HouseholdCapacityError('household_capacity_full', [contribution]);
    }

    return month;
  });
  const intl = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions');
  const resolved = new Intl.DateTimeFormat(locale).resolvedOptions();

  intl.mockReturnValue(resolved);

  const stop = await startVaultSocket(directory, 'https://nive.example.test');
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const monthArgs = ['month', '--month', '2026-01', '--scope', scopeId];
  const write = { id: crypto.randomUUID(), memberId: crypto.randomUUID(), date: '2026-01-01', amountMinor: '125' };
  const approval = { getClientCapabilities: vi.fn(), elicitInput: vi.fn() };
  const request = { requestId: 1, signal };

  try {
    await expect(runHouseholdLedgerCommand(monthArgs, directory, signal)).resolves.toBe(0);

    expect(stdout).toHaveBeenLastCalledWith(expect.stringContaining('Spent MXN 0.00'));
    expect(stderr).toHaveBeenLastCalledWith(`${notice}\n`);

    await expect(runHouseholdLedgerCommand([...monthArgs, '--json'], directory, signal)).resolves.toBe(0);

    expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toEqual(month);
    expect(stderr).toHaveBeenLastCalledWith(`${notice}\n`);

    await expect(
      runHouseholdTool('nive_household_month', { scopeId }, approval, directory, request),
    ).resolves.toMatchObject({ data: { capacity: [{ ...expense, message: notice }] } });

    const addArgs = [
      'contribution',
      'add',
      '--scope',
      scopeId,
      '--member',
      write.memberId,
      '--amount-minor',
      write.amountMinor,
      '--date',
      write.date,
      '--json',
    ];

    await expect(runHouseholdLedgerCommand(addArgs, directory, signal)).resolves.toBe(1);

    const error = { error: 'household_capacity_full', capacity: [contribution], message: full };

    expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toEqual({ status: 'error', ...error });
    expect(stderr).toHaveBeenLastCalledWith(`${full}\n`);

    await expect(
      runHouseholdTool('nive_household_contribution_add', { scopeId, value: write }, approval, directory, request),
    ).resolves.toEqual(error);

    await expect(
      runHouseholdTool(
        'nive_household_apply',
        {
          scopeId,
          operations: [
            { kind: 'add-contribution', value: write },
            { kind: 'void-contribution', id: write.id },
          ],
        },
        approval,
        directory,
        request,
      ),
    ).resolves.toEqual({ error: 'household_batch_capacity', capacity: [expense], message: batch });

    expect(approval.elicitInput).not.toHaveBeenCalled();

    // The 0.3.0 client sends an envelope without the capacity preference and parses strict replies.
    const legacyFrame = async (command: object) => {
      const socket = await ipcTransport.connectAgent(directory, signal);
      const frames = ipcTransport.frames(socket!);

      try {
        await ipcTransport.sendMessage(socket!, {
          acceptBatchNotices: true,
          command: { kind: 'household', scopeId, command },
        });

        const frame = await frames.next();

        return frame.value;
      } finally {
        socket!.destroy();

        await frames.return(undefined);
      }
    };
    const { capacity: _capacity, ...data } = month.data;

    await expect(legacyFrame({ kind: 'household-read', read: { query: 'month' } })).resolves.toEqual({
      status: 'ok',
      data,
    });

    await expect(
      legacyFrame({ kind: 'household-write', operations: [{ kind: 'add-contribution', value: write }] }),
    ).resolves.toEqual({ error: 'invalid_input', field: 'operations' });
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
    intl.mockRestore();
    invoke.mockRestore();
    stop();

    await rm(directory, { recursive: true, force: true });
  }
});

it('falls back to the 0.3.0 Household IPC request before dispatch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-cap-'));
  const command = {
    kind: 'household',
    scopeId: crypto.randomUUID(),
    command: { kind: 'household-read', read: { query: 'month' } },
  } as const;
  const legacy = z.strictObject({ acceptBatchNotices: z.literal(true), command: z.unknown() });
  const result = { status: 'ok' };
  const execute = vi.fn(() => [result]);
  const reply = vi.fn((request: unknown) =>
    legacy.safeParse(request).success ? execute() : [{ error: 'invalid_input', field: 'kind' }],
  );
  const stop = await startTestAgent(directory, reply);

  try {
    await expect(callVault(directory, command, new AbortController().signal, undefined, vi.fn())).resolves.toEqual(
      result,
    );

    expect(reply.mock.calls).toEqual([
      [{ acceptBatchNotices: true, acceptHouseholdCapacity: true, command }],
      [{ acceptBatchNotices: true, command }],
    ]);
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    stop();

    await rm(directory, { recursive: true, force: true });
  }
});
