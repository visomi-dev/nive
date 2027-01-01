import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { vaultLocalKey } from '@visomi-stack/shared-db';
import { createPinMethodId, encodeBytes } from '@visomi-stack/web-frontend-db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { InvalidFinanceInput } from './finance-errors';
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
  const client = {
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: vi.fn(() => answer),
  };

  return { client, respond };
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

it('returns unlocked counts over stdio and locks only Personal twice', async () => {
  const storage = await FileVaultStorage.open(directory);
  const unlocked = {
    status: 'unlocked',
    accounts: 2,
    transactions: 5,
    budgets: 1,
    pinWrapping: 'pin-only-v1',
  } as const;
  const invoke = vi.spyOn(VaultAgent.prototype, 'invoke').mockResolvedValueOnce(unlocked);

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

    await expect(client.callTool({ name: statusTool })).resolves.toMatchObject({ structuredContent: unlocked });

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
      { kind: 'vault-status' },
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
    ['no_pending_batch', 'No pending changes.'],
  ] as const;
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
    expect(invoke).not.toHaveBeenCalled();
    expect(params).toMatchObject({ mode: 'form', requestedSchema: { type: 'object', properties: {} } });
    expect(params.message).toContain('Changes waiting to sync on this computer will be lost.');
    expect(params.message).toContain('Changes already saved will stay.');

    return { action };
  });

  try {
    await client.connect(transport);

    const call = () => client.callTool({ name: discardTool });

    await expect(call()).resolves.toHaveProperty('structuredContent', { status: 'decline' });

    action = 'cancel';

    await expect(call()).resolves.toHaveProperty('structuredContent', { status: 'cancel' });

    expect(invoke).not.toHaveBeenCalled();

    action = 'accept';

    for (const [status, message] of outcomes) {
      invoke.mockClear().mockResolvedValueOnce({ status });

      await expect(call()).resolves.toHaveProperty('structuredContent', { status, message });

      expect(invoke.mock.calls.map(([command]) => command)).toEqual([{ kind: 'discard-pending-batch' }]);
    }
  } finally {
    await client.close();
  }
});

it('returns the terminal command without form support and rejects all supplied arguments', async () => {
  const command = vi.spyOn(socket, 'callVault');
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
  expect(command).not.toHaveBeenCalled();
});

it('omits private fields from errors returned by the vault agent', async () => {
  vi.spyOn(socket, 'callVault').mockRejectedValue(new InvalidFinanceInput(join(directory, 'vault.json')));

  const request = { requestId: 1, signal: new AbortController().signal };

  await expect(runVaultTool(statusTool, {}, noForms, directory, request)).resolves.toEqual({ error: 'invalid_input' });
});

it.each([false, true])('waits for approval when requiresApproval is %s', async (requiresApproval) => {
  const controller = new AbortController();
  const request = { requestId: 1, signal: controller.signal, requiresApproval };
  const command = vi.spyOn(socket, 'callVault').mockResolvedValue({ status: 'no_pending_batch' });
  const { client, respond } = approvalForm();
  const pending = runVaultTool(discardTool, {}, client, directory, request);

  expect(client.elicitInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'form' }), {
    relatedRequestId: request.requestId,
    signal: request.signal,
    timeout: 5 * 60_000,
  });
  expect(command).not.toHaveBeenCalled();

  respond({ action: 'accept' });

  await expect(pending).resolves.toEqual({ status: 'no_pending_batch', message: 'No pending changes.' });

  expect(command).toHaveBeenCalledExactlyOnceWith(directory, { kind: 'discard-pending-batch' }, request.signal);
});

it('sends no command if the tool request is aborted during approval', async () => {
  const controller = new AbortController();
  const request = { requestId: 1, signal: controller.signal };
  const command = vi.spyOn(socket, 'callVault');
  const { client, respond } = approvalForm();
  const pending = runVaultTool(discardTool, {}, client, directory, request);

  expect(client.elicitInput).toHaveBeenCalledOnce();

  controller.abort();
  respond({ action: 'accept' });

  await expect(pending).resolves.toEqual({ status: 'cancelled' });

  expect(command).not.toHaveBeenCalled();
});
