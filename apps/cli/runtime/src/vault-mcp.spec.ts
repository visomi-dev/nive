import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { vaultLocalKey } from '@visomi-stack/shared-db';
import { createPinMethodId, encodeBytes } from '@visomi-stack/web-frontend-db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { financeErrors, financeInput, InvalidFinanceInput } from './finance-errors';
import { VaultAgent } from './vault-agent';
import { runVaultTool } from './vault-mcp';
import * as socket from './vault-socket';
import { FileVaultStorage } from './vault-storage';

const origin = 'https://nive.example.test';
const statusTool = 'nive_vault_status';
const lockTool = 'nive_lock_vault';
const discardTool = 'nive_discard_pending_changes';
const noForms = { getClientCapabilities: () => ({ elicitation: { url: {} } }), elicitInput: vi.fn() };
const keychain = { read: async () => undefined, create: async () => undefined };

let directory: string;
let stop: (() => void) | undefined;

beforeEach(async () => {
  const path = await mkdtemp(join(tmpdir(), 'nive-mcp-vault-'));

  directory = path;
  noForms.elicitInput.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  stop?.();
  stop = undefined;

  await rm(directory, { recursive: true, force: true });
});

async function startRuntime() {
  const close = await socket.startVaultSocket(directory, origin, keychain);

  stop = close;

  return close;
}

function approvalForm() {
  let respond!: (result: ElicitResult) => void;
  const answer = new Promise<ElicitResult>((done) => {
    respond = done;
  });
  let show!: () => void;
  const shown = new Promise<void>((done) => {
    show = done;
  });
  const client = {
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: vi.fn(() => {
      show();

      return answer;
    }),
  };

  return { client, respond, shown };
}

async function enroll(storage: FileVaultStorage) {
  await storage.setEnrollment({
    binding: {
      origin,
      ownerId: crypto.randomUUID(),
      deviceId: crypto.randomUUID(),
      key: {
        ...vaultLocalKey({
          product: 'synthetic-example',
          tenantId: crypto.randomUUID(),
          scopeId: crypto.randomUUID(),
        }),
        generation: 1,
      },
      method: 'pin-argon2id',
      methodId: createPinMethodId(crypto),
    },
    anchor: { epoch: 1, checkpoint: encodeBytes(new Uint8Array(32)) },
  });
}

it.each([
  { status: 'not_enrolled' },
  { status: 'revoked' },
  { status: 'locked', pinWrapping: 'pin-only-v1' },
  { status: 'locked', pinWrapping: 'keychain-v2' },
] as const)('reports $status $pinWrapping with the agent stopped or running', async (expected) => {
  const storage = await FileVaultStorage.open(directory);

  if (expected.status === 'revoked') {
    await storage.reset(true);
  } else if (expected.status === 'locked') {
    await enroll(storage);

    if (expected.pinWrapping === 'keychain-v2') {
      await storage.setPinWrapping(expected.pinWrapping);
    }
  }

  const request = { requestId: 1, signal: new AbortController().signal };
  const status = () => runVaultTool(statusTool, undefined, noForms, directory, request);

  await expect(status()).resolves.toEqual(expected);

  await expect(socket.agentAvailable(directory)).resolves.toBe(false);

  await startRuntime();

  await expect(status()).resolves.toEqual(expected);
});

it('keeps the status fields when an older agent rejects the space option', async () => {
  const unlocked = { status: 'unlocked', accounts: 2, transactions: 5, budgets: 1 };
  const call = vi
    .spyOn(socket, 'callVault')
    .mockRejectedValueOnce(new InvalidFinanceInput('input'))
    .mockResolvedValueOnce(unlocked);
  const request = { requestId: 1, signal: new AbortController().signal };

  await expect(runVaultTool(statusTool, undefined, noForms, directory, request)).resolves.toEqual(unlocked);

  expect(call.mock.calls.map(([, command]) => command)).toEqual([
    { kind: 'vault-status', space: 'include' },
    { kind: 'vault-status' },
  ]);
});

it('returns unlocked counts, optional space and sync notices over stdio and locks only Personal twice', async () => {
  const storage = await FileVaultStorage.open(directory);
  const unlocked = {
    status: 'unlocked',
    accounts: 2,
    transactions: 5,
    budgets: 1,
    pinWrapping: 'pin-only-v1',
  } as const;
  const withSpace = {
    ...unlocked,
    space: { usedBytes: 840, limitBytes: 1000 },
    spaceWarning: 'Your vault is 84% full.',
  };
  const notice = { id: crypto.randomUUID(), operationId: crypto.randomUUID(), code: 'sync_batch_discarded' } as const;
  const invoke = vi
    .spyOn(VaultAgent.prototype, 'invoke')
    .mockResolvedValueOnce(unlocked)
    .mockImplementationOnce(async (...args) => {
      args[4]?.onBatchNotices?.([notice]);

      return withSpace;
    });

  await enroll(storage);

  const close = await startRuntime();

  const client = new Client({ name: 'nive-vault-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory },
  });

  try {
    await client.connect(transport);

    const { tools } = await client.listTools();

    for (const [name, readOnlyHint, destructiveHint, idempotentHint] of [
      [statusTool, true, false, true],
      [lockTool, false, false, true],
      [discardTool, false, true, false],
    ] as const) {
      expect(tools.find((tool) => tool.name === name)).toMatchObject({
        annotations: { readOnlyHint, destructiveHint, idempotentHint, openWorldHint: false },
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      });
    }

    await expect(client.callTool({ name: statusTool })).resolves.toHaveProperty('structuredContent', unlocked);

    await expect(client.callTool({ name: statusTool })).resolves.toHaveProperty('structuredContent', {
      ...withSpace,
      notices: [{ id: notice.id, code: notice.code, message: financeErrors.get(notice.code) }],
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(client.callTool({ name: lockTool })).resolves.toMatchObject({
        structuredContent: { status: 'locked' },
      });
    }

    close();
    stop = undefined;

    await expect(client.callTool({ name: statusTool })).resolves.toMatchObject({
      structuredContent: { status: 'locked', pinWrapping: 'pin-only-v1' },
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(client.callTool({ name: lockTool })).resolves.toMatchObject({
        structuredContent: { status: 'locked' },
      });
    }

    await expect(socket.agentAvailable(directory)).resolves.toBe(false);

    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      { kind: 'vault-status', space: 'include' },
      { kind: 'vault-status', space: 'include' },
      { kind: 'acknowledge-batch-notices', ids: [notice.id] },
      { kind: 'lock' },
      { kind: 'lock' },
    ]);
  } finally {
    await client.close();
  }
});

it('asks in a form over stdio before sending discard and returns each outcome', async () => {
  const outcomes = [
    ['pending_batch_saved', 'Your pending changes were already saved.'],
    ['pending_batch_discarded', 'Pending changes discarded from this computer.'],
    [
      'pending_batch_changed',
      'Nothing was discarded because the change you reviewed is no longer pending. Review your pending changes again.',
    ],
  ] as const;
  const operationId = crypto.randomUUID();
  const pending = { status: 'pending_batch', operationId };
  const check = { kind: 'pending-batch-status' };
  const invoke = vi.spyOn(VaultAgent.prototype, 'invoke');

  await startRuntime();

  const client = new Client(
    { name: 'nive-vault-test', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory },
  });
  let action: ElicitResult['action'] = 'decline';

  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([check]);
    expect(params).toMatchObject({ mode: 'form', requestedSchema: { type: 'object', properties: {} } });
    expect(params.message).toContain('Changes waiting to sync on this computer will be lost.');
    expect(params.message).toContain('Changes already saved will stay.');
    expect(JSON.stringify(params)).not.toContain(operationId);

    return { action };
  });

  try {
    await client.connect(transport);

    const call = () => client.callTool({ name: discardTool });

    for (const choice of ['decline', 'cancel'] as const) {
      action = choice;
      invoke.mockClear().mockResolvedValueOnce(pending);

      await expect(call()).resolves.toHaveProperty('structuredContent', { status: choice });

      expect(invoke.mock.calls.map(([command]) => command)).toEqual([check]);
    }

    action = 'accept';

    for (const [status, message] of outcomes) {
      invoke.mockClear().mockResolvedValueOnce(pending).mockResolvedValueOnce({ status });

      const result = await call();

      expect(result).toHaveProperty('structuredContent', { status, message });
      expect(JSON.stringify(result)).not.toContain(operationId);
      expect(invoke.mock.calls.map(([command]) => command)).toEqual([
        check,
        { kind: 'discard-pending-batch', expectedOperationId: operationId },
      ]);
    }
  } finally {
    await client.close();
  }
});

it('returns the terminal command without form support and rejects all supplied arguments', async () => {
  const pending = { status: 'pending_batch', operationId: crypto.randomUUID() };
  const command = vi.spyOn(socket, 'callVault').mockResolvedValueOnce(pending);
  const request = { requestId: 1, signal: new AbortController().signal };

  await expect(runVaultTool(discardTool, undefined, noForms, directory, request)).resolves.toEqual({
    status: 'approval_required',
    command: 'nive discard-pending-batch',
  });

  for (const name of [statusTool, lockTool, discardTool]) {
    await expect(runVaultTool(name, { pin: '024681', approved: true }, noForms, directory, request)).resolves.toEqual({
      error: 'invalid_input',
    });
  }

  expect(noForms.elicitInput).not.toHaveBeenCalled();
  expect(command).toHaveBeenCalledOnce();
});

it.each([false, true])('reports a locked vault without asking for approval (agent running: %s)', async (running) => {
  const storage = await FileVaultStorage.open(directory);

  await enroll(storage);

  if (running) {
    await startRuntime();
  }

  const request = { requestId: 1, signal: new AbortController().signal };
  const { client, respond } = approvalForm();

  respond({ action: 'accept' });

  await expect(runVaultTool(discardTool, {}, client, directory, request)).resolves.toEqual({
    error: 'locked',
    message: 'Vault locked. Run nive unlock in a terminal.',
  });

  expect(client.elicitInput).not.toHaveBeenCalled();
});

it('directs a kept pending change to its own review before asking for approval', async () => {
  const command = vi.spyOn(socket, 'callVault').mockResolvedValue({ status: 'kept_change_pending' });
  const request = { requestId: 1, signal: new AbortController().signal };
  const { client } = approvalForm();

  await expect(runVaultTool(discardTool, {}, client, directory, request)).resolves.toMatchObject({
    status: 'kept_change_pending',
    message: expect.stringContaining('nive_discard_change'),
  });

  expect(client.elicitInput).not.toHaveBeenCalled();
  expect(command).toHaveBeenCalledOnce();
});

it('reports no pending changes without asking for approval', async () => {
  const command = vi.spyOn(socket, 'callVault').mockResolvedValue({ status: 'no_pending_batch' });
  const request = { requestId: 1, signal: new AbortController().signal };
  const { client, respond } = approvalForm();

  respond({ action: 'accept' });

  await expect(runVaultTool(discardTool, {}, client, directory, request)).resolves.toEqual({
    status: 'no_pending_batch',
    message: 'No pending changes.',
  });

  expect(client.elicitInput).not.toHaveBeenCalled();
  expect(command.mock.calls.map(([, input]) => input)).toEqual([{ kind: 'pending-batch-status' }]);
});

it.each([false, true])('fails safely with an older agent (initial check succeeds: %s)', async (checked) => {
  const legacyDiscard = z.strictObject({ kind: z.literal('discard-pending-batch') });
  const discard = vi.fn(() => ({ status: 'pending_batch_discarded' }));
  const invoke = vi.spyOn(VaultAgent.prototype, 'invoke').mockImplementation(async (input) => {
    financeInput(legacyDiscard, input);

    return discard();
  });

  if (checked) {
    const pending = { status: 'pending_batch', operationId: crypto.randomUUID() };

    invoke.mockResolvedValueOnce(pending);
  }

  await startRuntime();

  const request = { requestId: 1, signal: new AbortController().signal };
  const { client, respond } = approvalForm();

  respond({ action: 'accept' });

  await expect(runVaultTool(discardTool, {}, client, directory, request)).resolves.toMatchObject({
    error: 'approval_unavailable',
  });

  expect(client.elicitInput).toHaveBeenCalledTimes(checked ? 1 : 0);
  expect(invoke).toHaveBeenCalledTimes(checked ? 2 : 1);
  expect(discard).not.toHaveBeenCalled();
});

it('omits private fields from errors returned by the vault agent', async () => {
  vi.spyOn(socket, 'callVault').mockRejectedValue(new InvalidFinanceInput(join(directory, 'vault.json')));

  const request = { requestId: 1, signal: new AbortController().signal };

  await expect(runVaultTool(statusTool, {}, noForms, directory, request)).resolves.toEqual({ error: 'invalid_input' });
});

it.each([false, true])('waits for approval when requiresApproval is %s', async (requiresApproval) => {
  const controller = new AbortController();
  const request = { requestId: 1, signal: controller.signal, requiresApproval };
  const operationId = crypto.randomUUID();
  const pendingBatch = { status: 'pending_batch', operationId };
  const command = vi.spyOn(socket, 'callVault').mockResolvedValueOnce(pendingBatch).mockResolvedValueOnce({
    status: 'pending_batch_discarded',
  });
  const { client, respond, shown } = approvalForm();
  const pending = runVaultTool(discardTool, {}, client, directory, request);

  await shown;

  expect(client.elicitInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'form' }), {
    relatedRequestId: request.requestId,
    signal: request.signal,
    timeout: 5 * 60_000,
  });
  expect(command.mock.calls.map(([, input]) => input)).toEqual([{ kind: 'pending-batch-status' }]);

  respond({ action: 'accept' });

  await expect(pending).resolves.toEqual({
    status: 'pending_batch_discarded',
    message: 'Pending changes discarded from this computer.',
  });

  expect(command.mock.calls.map(([, input]) => input)).toEqual([
    { kind: 'pending-batch-status' },
    { kind: 'discard-pending-batch', expectedOperationId: operationId },
  ]);
});

it('sends no discard if the tool request is aborted during approval', async () => {
  const controller = new AbortController();
  const request = { requestId: 1, signal: controller.signal };
  const pendingBatch = { status: 'pending_batch', operationId: crypto.randomUUID() };
  const command = vi.spyOn(socket, 'callVault').mockResolvedValueOnce(pendingBatch);
  const { client, respond, shown } = approvalForm();
  const pending = runVaultTool(discardTool, {}, client, directory, request);

  await shown;

  expect(client.elicitInput).toHaveBeenCalledOnce();

  controller.abort();
  respond({ action: 'accept' });

  await expect(pending).resolves.toEqual({ status: 'cancelled' });

  expect(command.mock.calls.map(([, input]) => input)).toEqual([{ kind: 'pending-batch-status' }]);
});
