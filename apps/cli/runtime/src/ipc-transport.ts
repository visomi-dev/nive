import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

import { authenticateClient } from './ipc-handshake';
import { pipePath, readIpcIdentity, type IpcIdentity } from './ipc-identity';
import { privateMode } from './private-path';
import { openWindowsPipe } from './windows-pipe-client';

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

export async function connectAgent(directory: string, signal: AbortSignal): Promise<Duplex | undefined> {
  const identity = await readIpcIdentity(directory);

  if (!identity) {
    return undefined;
  }

  try {
    const deadline = AbortSignal.timeout(3000);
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
