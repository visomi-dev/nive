import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

import { authenticateClient } from './ipc-handshake';
import { pipePath, readIpcIdentity, type IpcIdentity } from './ipc-identity';
import { privateMode } from './private-path';
import { openWindowsPipe } from './windows-pipe-client';

const maxLine = 4_000_000;
const chunkSize = 512 * 1024;

// An import has up to 2,000 rows with up to ten target descriptions each.
// A target occupies less than 8 KiB, including its references and escaped text.
export const maxIpcMessageBytes = 192 * 1024 * 1024;

type Chunk = { part: string; last: boolean };

function readChunk(value: unknown): Chunk | undefined {
  if (!value || typeof value !== 'object' || !('part' in value)) {
    return undefined;
  }

  if (
    typeof value.part !== 'string' ||
    !value.part.length ||
    value.part.length > chunkSize ||
    !('last' in value) ||
    typeof value.last !== 'boolean' ||
    Object.keys(value).length !== 2
  ) {
    throw new Error('invalid');
  }

  return { part: value.part, last: value.last };
}

async function* lines(socket: Duplex): AsyncGenerator<string> {
  let text = '';

  socket.setEncoding('utf8');

  for await (const data of socket.iterator({ destroyOnReturn: false })) {
    text += String(data);
    let newline = text.indexOf('\n');

    while (newline >= 0) {
      const line = text.slice(0, newline);

      text = text.slice(newline + 1);

      if (Buffer.byteLength(line) > maxLine) {
        throw new Error('invalid');
      }

      yield line;
      newline = text.indexOf('\n');
    }

    if (Buffer.byteLength(text) > maxLine) {
      throw new Error('invalid');
    }
  }

  if (text.length) {
    throw new Error('invalid');
  }
}

export async function* frames(socket: Duplex): AsyncGenerator<unknown> {
  let parts: string[] = [];
  let bytes = 0;

  for await (const line of lines(socket)) {
    const value: unknown = JSON.parse(line);
    const chunk = readChunk(value);

    if (chunk) {
      bytes += Buffer.byteLength(chunk.part);

      if (bytes > maxIpcMessageBytes || (!chunk.last && chunk.part.length !== chunkSize)) {
        throw new Error('invalid');
      }

      parts.push(chunk.part);

      if (chunk.last) {
        const message: unknown = JSON.parse(parts.join(''));

        parts = [];
        bytes = 0;
        yield message;
      }
    } else {
      if (parts.length) {
        throw new Error('invalid');
      }

      yield value;
    }
  }

  if (parts.length) {
    throw new Error('invalid');
  }
}

export function send(socket: Duplex, value: unknown) {
  if (!socket.destroyed && !socket.writableEnded) {
    socket.write(`${JSON.stringify(value)}\n`);
  }
}

export async function sendMessage(socket: Duplex, value: unknown) {
  const text = JSON.stringify(value);
  const bytes = Buffer.byteLength(text);

  if (bytes <= maxLine) {
    send(socket, value);

    return;
  }

  if (bytes > maxIpcMessageBytes) {
    throw new Error('invalid');
  }

  for (let offset = 0; offset < text.length; offset += chunkSize) {
    const part = text.slice(offset, offset + chunkSize);
    const last = offset + chunkSize >= text.length;
    const line = `${JSON.stringify({ part, last })}\n`;

    await new Promise<void>((resolve, reject) => {
      socket.write(line, (error) => (error ? reject(error) : resolve()));
    });
  }
}

export function socketPath(directory: string) {
  return join(directory, 'agent.sock');
}

async function unixSocketPresent(path: string) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return undefined;
    }

    throw error;
  });

  if (!info) {
    return false;
  }

  if (!info.isSocket() || !privateMode(info, 0o600)) {
    throw new Error('private_socket_required');
  }

  return true;
}

function openSocket(
  path: string,
  signal: AbortSignal,
  deadline = AbortSignal.timeout(2000),
): Promise<Socket | undefined> {
  signal.throwIfAborted();
  const socket = createConnection({ path, signal });
  const onTimeout = () => socket.destroy(new Error('agent_unavailable'));

  deadline.addEventListener('abort', onTimeout, { once: true });

  return new Promise((resolve, reject) => {
    socket.once('connect', () => {
      deadline.removeEventListener('abort', onTimeout);
      resolve(socket);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      deadline.removeEventListener('abort', onTimeout);

      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        resolve(undefined);

        return;
      }

      reject(new Error('agent_unavailable'));
    });
  });
}

export async function connectAgent(
  directory: string,
  signal: AbortSignal,
  connectionDeadline?: AbortSignal,
): Promise<Duplex | undefined> {
  const identity = await readIpcIdentity(directory);

  if (!identity) {
    return undefined;
  }

  try {
    const deadline = connectionDeadline ?? AbortSignal.timeout(3000);
    let socket: Duplex | undefined;

    if (process.platform === 'win32') {
      const windowsSocket = await openWindowsPipe(identity, signal, deadline);

      socket = windowsSocket;
    } else {
      const path = socketPath(directory);
      const present = await unixSocketPresent(path);

      if (!present) {
        return undefined;
      }

      const unixSocket = await openSocket(path, signal, deadline);

      socket = unixSocket;
    }

    if (socket) {
      await authenticateClient(socket, identity.secret, AbortSignal.any([signal, deadline]));
    }

    return socket;
  } finally {
    identity.secret.fill(0);
  }
}

export async function agentAvailable(directory: string): Promise<boolean> {
  const socket = await connectAgent(directory, AbortSignal.timeout(8000));

  socket?.destroy();

  return Boolean(socket);
}

export function listen(server: Server, path: string) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

export async function listenForAgent(server: Server, unixPath: string, identity: IpcIdentity) {
  if (process.platform === 'win32') {
    // libuv uses FILE_FLAG_FIRST_PIPE_INSTANCE for the first instance of this pipe.
    await listen(server, pipePath(identity));

    return;
  }

  const present = await unixSocketPresent(unixPath);

  if (present) {
    const running = await openSocket(unixPath, AbortSignal.timeout(1000));

    if (running || process.platform !== 'linux') {
      running?.destroy();

      throw new Error('agent_running');
    }

    await unlink(unixPath);
  }

  const mask = process.umask(0o177);

  try {
    await listen(server, unixPath);
  } finally {
    process.umask(mask);
  }

  await chmod(unixPath, 0o600);
}
