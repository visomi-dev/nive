import { createHash } from 'node:crypto';
import { chmod, lstat, realpath, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';

import { VaultError } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { AccountCredentials } from './account-credential';
import { VaultAgent, type Notice, type VaultCommand } from './vault-agent';
import { FileVaultStorage } from './vault-storage';

const maxLine = 2_000_000;
const noticeSchema = z.union([
  z.strictObject({ pairingCode: z.string().regex(/^\d{8}$/), reviewUrl: z.url() }),
  z.strictObject({ recoverySaved: z.literal(true) }),
]);
const reply = z.union([
  z.strictObject({ notice: noticeSchema }),
  z.strictObject({ error: z.string() }),
  z.strictObject({
    status: z.string(),
    accounts: z.number().optional(),
    transactions: z.number().optional(),
    budgets: z.number().optional(),
  }),
]);
const confirmation = z.strictObject({ saved: z.literal(true) });
const publicCodes = new Set([
  'account_mismatch',
  'busy',
  'cancelled',
  'init_resume',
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
  if (error instanceof VaultError) {
    return error.code;
  }

  if (error instanceof Error && publicCodes.has(error.message)) {
    return error.message;
  }

  return 'unavailable';
}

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

export async function callVault(
  directory: string,
  command: VaultCommand,
  signal: AbortSignal,
  onNotice?: (value: Notice) => Promise<boolean | void>,
) {
  const socket = await connect(directory, signal);

  if (!socket) {
    throw new VaultError('locked');
  }

  try {
    const iterator = frames(socket);

    send(socket, command);

    if ('pin' in command) {
      command.pin = '';
    }

    for await (const frame of iterator) {
      signal.throwIfAborted();
      const result = reply.parse(frame);

      if ('error' in result) {
        throw new Error(result.error);
      }

      if ('status' in result) {
        return result;
      }

      const confirmed = await onNotice?.(result.notice);

      if (!('recoverySaved' in result.notice)) {
        continue;
      }

      if (!confirmed) {
        throw new Error('cancelled');
      }

      send(socket, { saved: true });
    }

    throw new Error('unavailable');
  } finally {
    socket.destroy();
  }
}

async function handle(socket: Socket, agent: VaultAgent) {
  const controller = new AbortController();
  const iterator = frames(socket);

  socket.on('error', () => controller.abort());
  socket.once('close', () => controller.abort());

  try {
    const first = await iterator.next();

    if (first.done) {
      return;
    }

    const result = await agent.invoke(
      first.value,
      (value) => send(socket, { notice: value }),
      async (signal) => {
        const abort = () => socket.destroy();

        send(socket, { notice: { recoverySaved: true } });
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
    );

    send(socket, result);
  } catch (error) {
    send(socket, { error: safeError(error) });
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

export async function startVaultSocket(directory: string, origin: string) {
  const credentials = await AccountCredentials.open(directory);
  const canonicalDirectory = await realpath(directory);
  const path = socketPath(canonicalDirectory);
  // Linux abstract sockets act as an OS-released startup lock, so stale pathname cleanup is serialized.
  const guard = createServer((socket) => socket.destroy());

  if (process.platform === 'linux') {
    const identity = createHash('sha256').update(path).digest('hex');

    await listen(guard, `\0nive-${process.getuid?.()}-${identity}`);
  }

  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    socket.setTimeout(6 * 60_000, () => socket.destroy());
    // Node exposes no peer-credential API. The kernel checks the owner-only directory and socket.
    void (agent ? handle(socket, agent) : Promise.resolve(socket.destroy())).catch(() => socket.destroy());
  });
  let agent: VaultAgent | undefined;
  const close = () => {
    agent?.lock();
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

    agent = new VaultAgent(credentials, origin, storage);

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
