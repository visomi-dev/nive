import { createHash } from 'node:crypto';
import { chmod, lstat, realpath, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';

import { VaultError } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { financeErrors, financeInput, householdOperationErrors, InvalidFinanceInput } from './finance-errors';
import { financeReply, isFinanceCommand } from './finance-protocol';
import { householdReply, householdReview, householdScopeSelection } from './household-protocol';
import { AccountHttpError } from './account-client';
import { AccountCredentials } from './account-credential';
import { VaultAgent } from './vault-agent';
import { householdActions, type Notice, type VaultCommand } from './vault-protocol';
import type { RuntimeKeychain } from './vault-keychain';
import { VaultHttp, VaultHttpError } from './vault-http';
import { FileVaultStorage, localHouseholdScope, pinWrappingSchema } from './vault-storage';

const householdCommand = householdScopeSelection.extend({
  kind: z.literal('household'),
  command: z.discriminatedUnion('kind', householdActions),
});

export type HouseholdCommand = z.input<typeof householdCommand>;

type SocketCommand = VaultCommand | HouseholdCommand | { kind: 'lock-all' };
const lockAll = z.strictObject({ kind: z.literal('lock-all') });

// A 50-row import may list the same 1,000 eligible movement IDs for every row.
const maxLine = 4_000_000;
const noticeSchema = z.union([
  z.strictObject({ pairingCode: z.string().regex(/^\d{8}$/), reviewUrl: z.url() }),
  z.strictObject({ recoverySaved: z.literal(true), passphrase: z.string().regex(/^[a-z-]+(?: [a-z-]+){5}$/) }),
  z.strictObject({ approvalDigest: z.hash('sha256'), householdReview: householdReview.optional() }),
]);
const statusReply = z.strictObject({
  status: z.string(),
  accounts: z.number().optional(),
  transactions: z.number().optional(),
  budgets: z.number().optional(),
  pinWrapping: pinWrappingSchema.optional(),
});
const reply = z.union([
  z.strictObject({ notice: noticeSchema }),
  z.strictObject({ error: z.string(), field: z.string().optional() }),
  financeReply,
  householdReply,
  statusReply,
]);
const confirmation = z.strictObject({ saved: z.literal(true) });
const approval = z.strictObject({ digest: z.hash('sha256') });
const publicCodes = new Set([
  'account_mismatch',
  'busy',
  'cancelled',
  'init_resume',
  'keychain_unavailable',
  'household_missing',
  'household_scope_required',
  'household_ledger_unreadable',
  'invalid',
  'ledger_missing',
  'ledger_not_empty',
  'login_required',
  'not_enrolled',
  'plan_changed',
  'recovery_exists',
  'recovery_write_failed',
  'revoked',
  'rotation_pending',
  'sync_conflict',
  'unlock_existing',
  'vault_exists',
  'vault_missing',
]);

function safeError(error: unknown) {
  if (error instanceof VaultHttpError && error.code) {
    const code = vaultHttpCodes.get(error.code);

    if (code) {
      return code;
    }
  }

  if (error instanceof VaultHttpError || error instanceof AccountHttpError) {
    if (error.status === 401) {
      return 'login_required';
    }

    if (error.status === 429) {
      return 'rate_limited';
    }
  }

  if (error instanceof VaultError) {
    return error.code;
  }

  if (
    error instanceof Error &&
    (publicCodes.has(error.message) || financeErrors.has(error.message) || householdOperationErrors.has(error.message))
  ) {
    return error.message;
  }

  return 'unavailable';
}

const vaultHttpCodes = new Map([
  ['household_history_limit', 'household_history_limit'],
  ['rotation_required', 'rotation_pending'],
  ['device_approval_required', 'device_approval_required'],
  ['device_state_conflict', 'sync_conflict'],
]);

async function* frames(socket: Socket): AsyncGenerator<unknown> {
  let text = '';

  socket.setEncoding('utf8');

  for await (const data of socket.iterator({ destroyOnReturn: false })) {
    text += String(data);

    if (text.length > maxLine) {
      throw new Error('invalid');
    }

    let newline = text.indexOf('\n');

    while (newline >= 0) {
      const value: unknown = JSON.parse(text.slice(0, newline));

      text = text.slice(newline + 1);

      yield value;
      newline = text.indexOf('\n');
    }
  }
}

function send(socket: Socket, value: unknown) {
  if (!socket.destroyed && !socket.writableEnded) {
    socket.write(`${JSON.stringify(value)}\n`);
  }
}

export function socketPath(directory: string) {
  return join(directory, 'agent.sock');
}

async function connect(directory: string, signal?: AbortSignal): Promise<Socket | undefined> {
  const path = socketPath(directory);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return undefined;
    }

    throw error;
  });

  if (!info) {
    return undefined;
  }

  if (!info.isSocket() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o600) {
    throw new Error('private_socket_required');
  }

  const socket = createConnection({ path, signal });

  return new Promise<Socket | undefined>((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        resolve(undefined);

        return;
      }

      reject(error);
    });
  });
}

export async function agentAvailable(directory: string): Promise<boolean> {
  const socket = await connect(directory, AbortSignal.timeout(1000));

  socket?.destroy();

  return Boolean(socket);
}

type OnNotice = (value: Notice) => Promise<boolean | string | void>;

async function unavailableVault(directory: string, command: SocketCommand): Promise<z.infer<typeof statusReply>> {
  if (command.kind === 'household') {
    await AccountCredentials.open(directory);

    const scope = await localHouseholdScope(directory, command.scopeId);
    const storage = await (scope ? FileVaultStorage.open(directory, scope) : undefined);
    const status = householdLockState(storage);

    if (command.command.kind === 'vault-status') {
      return { status };
    }

    throw new Error(status);
  }

  if (isFinanceCommand(command.kind)) {
    const storage = await FileVaultStorage.open(directory);
    const credentials = await AccountCredentials.open(directory);

    if (storage.revoked) {
      throw new Error('revoked');
    }

    const signedIn = await credentials.read();

    if (!signedIn) {
      throw new Error('login_required');
    }

    if (!storage.enrollment) {
      throw new Error('not_enrolled');
    }
  }

  throw new VaultError('locked');
}

function householdLockState(storage?: FileVaultStorage) {
  if (storage?.revoked) {
    return 'revoked';
  }

  return storage?.enrollment ? 'locked' : 'not_enrolled';
}

function decodeReply(frame: unknown) {
  const result = reply.parse(frame);

  if ('error' in result) {
    if (result.error === 'invalid_input' && result.field) {
      throw new InvalidFinanceInput(result.field);
    }

    throw new Error(result.error);
  }

  return result;
}

async function answerNotice(socket: Socket, notice: Notice, onNotice?: OnNotice) {
  const confirmed = await onNotice?.(notice);

  if ('approvalDigest' in notice) {
    if (typeof confirmed !== 'string') {
      return false;
    }

    send(socket, { digest: confirmed });
  }

  if ('recoverySaved' in notice) {
    if (!confirmed) {
      throw new Error('cancelled');
    }

    send(socket, { saved: true });
  }

  return true;
}

export function callVault(
  directory: string,
  command: HouseholdCommand,
  signal: AbortSignal,
  onNotice?: OnNotice,
): Promise<z.infer<typeof householdReply | typeof statusReply>>;
export function callVault(
  directory: string,
  command: Exclude<SocketCommand, HouseholdCommand>,
  signal: AbortSignal,
  onNotice?: OnNotice,
): Promise<z.infer<typeof financeReply | typeof statusReply>>;

export async function callVault(directory: string, command: SocketCommand, signal: AbortSignal, onNotice?: OnNotice) {
  const socket = await connect(directory, signal);

  if (!socket) {
    return unavailableVault(directory, command);
  }

  try {
    const iterator = frames(socket);

    send(socket, command);

    const action = command.kind === 'household' ? command.command : command;

    if ('pin' in action) {
      action.pin = '';
    }

    for await (const frame of iterator) {
      signal.throwIfAborted();
      const result = decodeReply(frame);

      if ('status' in result) {
        return result;
      }

      const proceed = await answerNotice(socket, result.notice, onNotice);

      if (!proceed) {
        return { status: 'declined' };
      }
    }

    throw new Error('unavailable');
  } finally {
    socket.destroy();
  }
}

async function handle(socket: Socket, invoke: VaultAgent['invoke']) {
  const controller = new AbortController();
  const iterator = frames(socket);

  socket.on('error', () => controller.abort());
  socket.once('close', () => controller.abort());

  try {
    const first = await iterator.next();

    if (first.done) {
      return;
    }

    const result = await invoke(
      first.value,
      (value) => send(socket, { notice: value }),
      async (signal, passphrase?: string) => {
        const abort = () => socket.destroy();

        send(socket, { notice: { recoverySaved: true, passphrase } });
        signal.addEventListener('abort', abort, { once: true });

        try {
          signal.throwIfAborted();
          const frame = await iterator.next();

          if (frame.done || !confirmation.safeParse(frame.value).success) {
            throw new Error('cancelled');
          }

          signal.throwIfAborted();
        } finally {
          signal.removeEventListener('abort', abort);
        }
      },
      controller.signal,
      {
        approve: async (digest, signal, review) => {
          const abort = () => socket.destroy();

          send(socket, { notice: { approvalDigest: digest, householdReview: review } });
          signal.addEventListener('abort', abort, { once: true });

          try {
            signal.throwIfAborted();
            const frame = await iterator.next();

            signal.throwIfAborted();

            return approval.safeParse(frame.value).data?.digest;
          } finally {
            signal.removeEventListener('abort', abort);
          }
        },
      },
    );

    send(socket, result);
  } catch (error) {
    const failure =
      error instanceof InvalidFinanceInput
        ? { error: 'invalid_input', field: error.field }
        : { error: safeError(error) };

    send(socket, failure);
  } finally {
    socket.end();

    await iterator.return(undefined);
  }
}

function listen(server: Server, path: string) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

export async function startVaultSocket(directory: string, origin: string, keychain?: RuntimeKeychain) {
  const credentials = await AccountCredentials.open(directory);
  const canonicalDirectory = await realpath(directory);
  const path = socketPath(canonicalDirectory);
  // Linux abstract sockets act as an OS-released startup lock, so stale pathname cleanup is serialized.
  const guard = createServer((socket) => socket.destroy());

  if (process.platform === 'linux') {
    const identity = createHash('sha256').update(path).digest('hex');

    await listen(guard, `\0nive-${process.getuid?.()}-${identity}`);
  }

  let personal: VaultAgent | undefined;
  const households = new Map<string, Promise<VaultAgent>>();
  let operations = new AbortController();
  const lockVaults = async () => {
    operations.abort();
    operations = new AbortController();
    personal?.lock();

    await Promise.allSettled(
      [...households.values()].map(async (opening) => {
        const agent = await opening;

        agent.lock();
      }),
    );
  };
  const householdAgent = (scopeId: string) => {
    let opening = households.get(scopeId);

    if (!opening) {
      opening = FileVaultStorage.open(canonicalDirectory, scopeId).then(
        (storage) => new VaultAgent(credentials, origin, storage, true, keychain),
        (error: unknown) => {
          households.delete(scopeId);

          throw error;
        },
      );
      households.set(scopeId, opening);
    }

    return opening;
  };
  const invoke: VaultAgent['invoke'] = async (input, notify, confirm, signal, options) => {
    if (lockAll.safeParse(input).success) {
      await lockVaults();

      return { status: 'locked' };
    }

    const lifetime = AbortSignal.any([signal, operations.signal]);

    if (!input || typeof input !== 'object' || !('kind' in input) || input.kind !== 'household') {
      return personal!.invoke(input, notify, confirm, lifetime, options);
    }

    const { command, scopeId: requested } = financeInput(householdCommand, input);
    const target = await (command.kind === 'join'
      ? VaultHttp.open(credentials, origin, lifetime).then((api) => api.household(lifetime, requested))
      : undefined);
    const scopeId = await (target?.scopeId ?? localHouseholdScope(canonicalDirectory, requested));

    if (!scopeId) {
      if (command.kind === 'lock' || command.kind === 'vault-status') {
        return { status: command.kind === 'lock' ? 'locked' : 'not_enrolled' };
      }

      throw new Error('not_enrolled');
    }

    const agent = await householdAgent(scopeId);

    lifetime.throwIfAborted();

    return agent.invoke(command, notify, confirm, lifetime, { ...options, target });
  };
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    socket.setTimeout(6 * 60_000, () => socket.destroy());
    // Node exposes no peer-credential API. The kernel checks the owner-only directory and socket.
    void handle(socket, invoke).catch(() => socket.destroy());
  });
  const close = () => {
    void lockVaults();
    for (const socket of clients) {
      socket.destroy();
    }
    server.close();
    guard.close();
  };

  try {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return undefined;
      }

      throw error;
    });

    if (info) {
      const running = await agentAvailable(directory);

      if (running || process.platform !== 'linux') {
        throw new Error('agent_running');
      }

      await unlink(path);
    }

    const storage = await FileVaultStorage.open(directory);

    personal = new VaultAgent(credentials, origin, storage, false, keychain);

    const mask = process.umask(0o177);

    try {
      await listen(server, path);
    } finally {
      process.umask(mask);
    }

    await chmod(path, 0o600);

    return close;
  } catch (error) {
    close();

    throw error;
  }
}

export function approveReviewedPlan(notice: Notice, digest: string) {
  if ('approvalDigest' in notice) {
    if (notice.approvalDigest !== digest) {
      throw new Error('plan_changed');
    }

    return digest;
  }

  return undefined;
}

export type CallPersonalVault = (...args: Parameters<typeof callVault>) => ReturnType<typeof callVault>;
