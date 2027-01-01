import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootstrapDigest, bootstrapPlanSchema } from '@nive/finance';
import {
  createPinMethodId,
  deviceCustodyContext,
  encodeBytes,
  replicaId,
  signSyncWrite,
} from '@visomi-stack/web-frontend-db';
import { keyDomainId, vaultLocalKey, type WrappingContext } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { reviewMcpBootstrap } from './bootstrap-mcp';
import { reviewInTerminal } from './terminal';
import type { RuntimeKeychain } from './vault-keychain';
import { RuntimeCustody } from './vault-custody';
import { AccountCredentials } from './account-credential';
import { ipcIdentityFile, pipePath, readIpcIdentity } from './ipc-identity';
import { agentAvailable, callVault, socketPath, startVaultSocket } from './vault-socket';
import { startAgent } from './start-agent';
import { initialSnapshot } from './vault-snapshot';
import { FileVaultStorage } from './vault-storage';

it.each([
  ['missing PIN wrapping', { pinWrapping: undefined }],
  ['unversioned outbox', { outbox: { write: { protocol: 1, authorization: { target: {} } }, seen: false } }],
  ['unbound outbox', { outbox: { write: { protocol: 1, authorization: {} }, seen: false } }],
])('asks to link again and preserves the file for %s', async (_shape, fields) => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-unsupported-snapshot-'));
  const path = join(directory, 'vault.json');
  const saved = JSON.stringify({ ...initialSnapshot(), ...fields });

  try {
    await writeFile(path, saved, { mode: 0o600 });

    await expect(FileVaultStorage.open(directory)).rejects.toThrow('vault_relink_required');

    await expect(startAgent(directory, origin, AbortSignal.timeout(1000))).rejects.toThrow('vault_relink_required');

    await expect(readFile(path, 'utf8')).resolves.toBe(saved);

    const original = await stat(path);

    expect(original.mode & 0o777).toBe(0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const origin = 'http://localhost:8080';
const pin = () => new TextEncoder().encode('024681');
const plan = bootstrapPlanSchema.parse({
  accounts: [{ name: 'Synthetic savings', currency: 'MXN', openingMinor: '100' }],
  transactions: [],
  budgets: [],
});

// Argon2id derivation is CPU-bound and can be slow on shared CI runners.
it('wraps keys and identity, restores a device only with its PIN and erases wrappers after revocation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-vault-unit-'));
  const signal = new AbortController().signal;
  const target = { product: 'synthetic-example' as const, tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };

  try {
    const storage = await FileVaultStorage.open(directory);
    const binding: WrappingContext = {
      ownerId: crypto.randomUUID(),
      deviceId: crypto.randomUUID(),
      origin,
      key: { ...vaultLocalKey(target), generation: 1 },
      method: 'pin-argon2id',
      methodId: createPinMethodId(crypto),
    };
    const supplied = pin();
    const first = await RuntimeCustody.open(storage, binding, supplied, signal);

    expect(supplied.every((byte) => byte === 0)).toBe(true);

    await first.device.unlock(true);

    await first.vault.initialize(binding);

    const keys = await first.device.publicKeys();

    const id = replicaId(binding.ownerId, binding.key, binding.key.scope);
    const checkpoint = encodeBytes(crypto.getRandomValues(new Uint8Array(32)));
    const objectId = crypto.randomUUID();

    await storage.setEnrollment({ binding, anchor: { epoch: 1, checkpoint } });

    const before = await storage.pin(id);
    const envelope = await first.vault.encrypt(
      {
        key: binding.key,
        target: binding.key.scope,
        kind: 'record',
        schemaVersion: 1,
        revision: 1,
        previousCheckpoint: null,
        objectId,
      },
      new TextEncoder().encode('Synthetic ledger data'),
    );
    const write = await signSyncWrite(crypto, binding, first.device, before, {
      envelope,
      current: () => signal.throwIfAborted(),
    });

    await storage.enqueue(id, write);

    await expect(storage.acknowledged(id, write.operationId)).rejects.toThrow('revision-conflict');

    const event = { cursor: 1, checkpoint, previousCheckpoint: null, envelope };
    const after = { ...before, cursor: 1, checkpoint };

    await storage.commit(id, before, after, [event]);

    await expect(storage.commit(id, before, after, [event])).rejects.toThrow('revision-conflict');

    await storage.acknowledged(id, write.operationId);

    await expect(storage.unit(id, objectId)).resolves.toEqual(envelope);

    first.close();

    await expect(first.device.publicKeys()).rejects.toThrow('locked');

    expect(first.vault.state).toBe('unavailable');

    const filename = join(directory, 'vault.json');

    const info = await stat(filename);

    expect(info.mode & 0o777).toBe(0o600);
    const disk = await readFile(filename, 'utf8');

    expect(disk).not.toContain('024681');
    expect(disk).not.toContain('privateKey');
    expect(disk).not.toContain('Synthetic ledger data');
    expect(disk).toContain('ciphertext');
    const reopened = await FileVaultStorage.open(directory);
    const wrong = await RuntimeCustody.open(reopened, binding, new TextEncoder().encode('111111'), signal);

    try {
      await expect(wrong.device.unlock()).rejects.toThrow();
    } finally {
      wrong.close();
    }

    const correct = await RuntimeCustody.open(reopened, binding, pin(), signal);

    try {
      await correct.device.unlock();

      await correct.vault.unlock(binding);

      await expect(correct.device.publicKeys()).resolves.toEqual(keys);

      const wrapperId = keyDomainId(binding.ownerId, deviceCustodyContext(binding).key);

      await expect(reopened.getKey(wrapperId)).resolves.toBeDefined();

      await expect(reopened.reserveEncryption(wrapperId, 1)).rejects.toThrow('quota');

      const unavailable: RuntimeKeychain = { read: async () => undefined, create: async () => undefined };

      expect(reopened.pinWrapping).toBe('pin-only-v1');

      await correct.protectPin(unavailable, signal);

      const fallback = await FileVaultStorage.open(directory);

      expect(fallback.pinWrapping).toBe('pin-only-v1');

      const items = new Map<string, Buffer>();
      const keychain: RuntimeKeychain = {
        read: async (deviceId) => {
          const item = items.get(deviceId);

          return item && Buffer.from(item);
        },
        create: async (deviceId) => {
          const item = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));

          items.set(deviceId, Buffer.from(item));

          return item;
        },
      };

      await correct.protectPin(keychain, signal);

      const migrated = await FileVaultStorage.open(directory);

      expect(migrated.pinWrapping).toBe('keychain-v2');

      const stop = await startVaultSocket(directory, origin, keychain);

      try {
        await expect(callVault(directory, { kind: 'vault-status' }, signal)).resolves.toEqual({
          status: 'locked',
          pinWrapping: 'keychain-v2',
        });
      } finally {
        stop();
      }

      await expect(RuntimeCustody.open(migrated, binding, pin(), signal, unavailable)).rejects.toThrow(
        'keychain_unavailable',
      );

      const bound = await RuntimeCustody.open(migrated, binding, pin(), signal, keychain);

      try {
        await bound.device.unlock();

        await bound.vault.unlock(binding);

        await expect(bound.device.publicKeys()).resolves.toEqual(keys);

        await expect(migrated.reserveEncryption(wrapperId, 1)).rejects.toThrow('quota');

        await expect(migrated.unit(id, objectId)).resolves.toEqual(envelope);
      } finally {
        bound.close();
      }

      await migrated.reset(true);

      const revoked = await FileVaultStorage.open(directory);

      expect(revoked.revoked).toBe(true);

      await expect(revoked.getKey(wrapperId)).resolves.toBeUndefined();
    } finally {
      correct.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

it('owns a private socket and accepts lock from a separate client', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-vault-socket-'));
  const stop = await startVaultSocket(directory, origin);
  const signal = new AbortController().signal;

  try {
    const info = await stat(socketPath(directory));
    const running = await agentAvailable(directory);

    expect(info.mode & 0o777).toBe(0o600);
    expect(running).toBe(true);

    await expect(startVaultSocket(directory, origin)).rejects.toThrow();

    await expect(callVault(directory, { kind: 'lock' }, signal)).resolves.toEqual({ status: 'locked' });

    await expect(callVault(directory, { kind: 'vault-status' }, signal)).resolves.toEqual({ status: 'not_enrolled' });

    const credentials = await AccountCredentials.open(directory);

    await expect(credentials.read()).resolves.toBeUndefined();
  } finally {
    stop();

    await rm(directory, { recursive: true, force: true });
  }
});

it('reports saved personal revocation with or without the agent socket', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-revoked-'));
  const signal = new AbortController().signal;
  const checkRevocation = async () => {
    await expect(callVault(directory, { kind: 'vault-status' }, signal)).resolves.toEqual({ status: 'revoked' });

    await expect(callVault(directory, { kind: 'finance-read', read: { query: 'accounts' } }, signal)).rejects.toThrow(
      'revoked',
    );
  };

  try {
    const storage = await FileVaultStorage.open(directory);

    await storage.reset(true);

    await checkRevocation();

    const stop = await startVaultSocket(directory, origin);

    try {
      await checkRevocation();
    } finally {
      stop();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('fails closed on a wrong IPC secret or nonprivate identity file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-vault-ipc-'));
  const stop = await startVaultSocket(directory, origin);
  const identity = join(directory, ipcIdentityFile);

  try {
    const stored = await readFile(identity);
    const parsed = await readIpcIdentity(directory);
    const mode = await stat(identity);

    expect(parsed?.name).toMatch(/^[a-f0-9]{32}$/);
    expect(parsed?.secret).toHaveLength(32);
    expect(pipePath(parsed!)).toBe(String.raw`\\.\pipe\nive-${parsed!.name}`);
    expect(mode.mode & 0o777).toBe(0o600);

    const wrong = Buffer.from(stored);

    wrong[wrong.length - 1] ^= 1;

    await writeFile(identity, wrong);

    await expect(callVault(directory, { kind: 'lock' }, AbortSignal.timeout(2500))).rejects.toThrow(
      'agent_unavailable',
    );

    await writeFile(identity, stored);

    await chmod(identity, 0o644);

    await expect(agentAvailable(directory)).rejects.toThrow('private_ipc_required');
  } finally {
    stop();

    await rm(directory, { recursive: true, force: true });
  }
});

it('requires an explicit y in the terminal after displaying the plan', async () => {
  const terminal = { isTTY: true, write: vi.fn(), question: vi.fn().mockResolvedValue('y') };

  const digest = await bootstrapDigest(plan);

  await expect(reviewInTerminal({ kind: 'bootstrap', plan }, terminal)).resolves.toBe(digest);

  expect(terminal.write).toHaveBeenCalledWith(expect.stringContaining('Synthetic savings'));
  expect(terminal.question).toHaveBeenLastCalledWith('Apply this plan? [y/N] ');

  terminal.question.mockResolvedValue('Y');

  await expect(reviewInTerminal({ kind: 'bootstrap', plan }, terminal)).resolves.toBeUndefined();

  terminal.question.mockClear();

  await expect(reviewInTerminal({ kind: 'bootstrap', plan }, { ...terminal, isTTY: false })).rejects.toThrow(
    'terminal_required',
  );

  expect(terminal.question).not.toHaveBeenCalled();
});

it('only calls apply for a form elicitation accepted by the MCP client', async () => {
  const apply = vi.fn().mockResolvedValue({ status: 'applied' });
  const request = { requestId: 7, signal: new AbortController().signal };
  const client = {
    getClientCapabilities: vi.fn().mockReturnValue({ elicitation: { form: {} } }),
    elicitInput: vi.fn(),
  };
  const review = (input: unknown) => reviewMcpBootstrap(input, client, '/synthetic', request, apply);

  client.elicitInput.mockResolvedValue({ action: 'decline' });

  await expect(review({ plan })).resolves.toMatchObject({ status: 'decline' });

  client.elicitInput.mockResolvedValue({ action: 'cancel' });

  await expect(review({ plan })).resolves.toMatchObject({ status: 'cancel' });

  await expect(review({ plan, approved: true })).resolves.toMatchObject({ error: 'invalid_plan' });

  client.getClientCapabilities.mockReturnValue({});

  await expect(review({ plan })).resolves.toMatchObject({ status: 'approval_required' });

  expect(apply).not.toHaveBeenCalled();

  client.getClientCapabilities.mockReturnValue({ elicitation: { form: {} } });
  client.elicitInput.mockResolvedValue({ action: 'accept', content: {} });

  await expect(review({ plan })).resolves.toMatchObject({ status: 'applied' });

  const digest = await bootstrapDigest(plan);

  expect(apply).toHaveBeenCalledExactlyOnceWith(
    '/synthetic',
    { kind: 'bootstrap', plan },
    request.signal,
    expect.any(Function),
  );

  await expect(apply.mock.calls[0][3]({ approvalDigest: digest })).resolves.toBe(digest);

  expect(client.elicitInput).toHaveBeenLastCalledWith(
    expect.objectContaining({
      mode: 'form',
      message: expect.stringContaining('Synthetic savings'),
    }),
    expect.objectContaining({ relatedRequestId: 7 }),
  );
});

it('restores separate Household snapshots after a socket restart without changing Personal storage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-vault-scopes-'));
  const signal = AbortSignal.timeout(10_000);
  const scopes = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const ownerId = crypto.randomUUID();
  const anchor = { epoch: 1, checkpoint: encodeBytes(crypto.getRandomValues(new Uint8Array(32))) };
  const status = (scopeId?: string) =>
    callVault(directory, { kind: 'household', scopeId, command: { kind: 'vault-status' } }, signal);

  try {
    for (const [index, scopeId] of scopes.entries()) {
      const storage = await FileVaultStorage.open(directory, index === 0 ? undefined : scopeId);
      const key = {
        ...vaultLocalKey({ product: 'synthetic-example', tenantId: crypto.randomUUID(), scopeId }),
        generation: 1,
      };
      const binding: WrappingContext = {
        deviceId: crypto.randomUUID(),
        ownerId,
        key,
        origin,
        method: 'pin-argon2id',
        methodId: createPinMethodId(crypto),
      };

      await storage.setEnrollment({ binding, anchor });

      const id = replicaId(ownerId, key, key.scope);
      const before = await storage.pin(id);

      await storage.commit(
        id,
        before,
        {
          cursor: index + 1,
          checkpoint: anchor.checkpoint,
          epoch: 1,
          generation: 1,
        },
        [],
      );
    }

    const personal = await readFile(join(directory, 'vault.json'), 'utf8');

    for (let restart = 0; restart < 2; restart++) {
      const stop = await startVaultSocket(directory, origin);

      try {
        await expect(status()).rejects.toThrow('household_scope_required');

        await expect(status(scopes[1])).resolves.toEqual({ status: 'locked' });

        await expect(status(scopes[2])).resolves.toEqual({ status: 'locked' });

        await expect(callVault(directory, { kind: 'lock-all' }, signal)).resolves.toEqual({ status: 'locked' });
      } finally {
        stop();
      }
    }

    const household = join(directory, `household-${scopes[1]}.json`);
    const info = await stat(household);
    const first = await readFile(household, 'utf8');
    const second = await readFile(join(directory, `household-${scopes[2]}.json`), 'utf8');
    const unchanged = await readFile(join(directory, 'vault.json'), 'utf8');

    expect(info.mode & 0o777).toBe(0o600);
    expect(JSON.parse(first)).toMatchObject({ pin: { cursor: 2 } });
    expect(JSON.parse(second)).toMatchObject({ pin: { cursor: 3 } });
    expect(unchanged).toBe(personal);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
