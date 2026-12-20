import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { isPrivateFile, privateMode, syncDirectory, writePrivateFile } from './private-path';

export const ipcIdentityFile = 'ipc-identity';

const nameSize = 16;
const recordSize = nameSize + 32;

export type IpcIdentity = { name: string; secret: Buffer };

export function pipePath(identity: IpcIdentity) {
  return String.raw`\\.\pipe\nive-${identity.name}`;
}

export async function readIpcIdentity(directory: string): Promise<IpcIdentity | undefined> {
  const path = join(directory, ipcIdentityFile);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return undefined;
      }

      throw new Error('private_ipc_required');
    },
  );

  if (!file) {
    return undefined;
  }

  try {
    const info = await file.stat();
    const privateFile = await isPrivateFile(path, info);

    if (!privateFile || info.size !== recordSize) {
      throw new Error('private_ipc_required');
    }

    if (process.platform !== 'win32') {
      const parent = await lstat(directory);

      if (!parent.isDirectory() || !privateMode(parent, 0o700)) {
        throw new Error('private_ipc_required');
      }
    }

    const bytes = Buffer.alloc(recordSize + 1);
    const { bytesRead } = await file.read(bytes);

    if (bytesRead !== recordSize) {
      throw new Error('private_ipc_required');
    }

    return { name: bytes.subarray(0, nameSize).toString('hex'), secret: bytes.subarray(nameSize, recordSize) };
  } finally {
    await file.close();
  }
}

async function publishIdentity(directory: string, replace: boolean) {
  const path = join(directory, ipcIdentityFile);
  const temporary = join(directory, `.${randomUUID()}.ipc`);
  const record = randomBytes(recordSize);

  try {
    await writePrivateFile(temporary, record);

    if (replace) {
      await rename(temporary, path);
    } else {
      // Publish the complete identity atomically even when multiple agents start together.
      await link(temporary, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') {
          throw error;
        }
      });
    }

    await syncDirectory(directory);
  } finally {
    record.fill(0);

    await rm(temporary, { force: true });
  }
}

export async function ensureIpcIdentity(directory: string): Promise<IpcIdentity> {
  const existing = await readIpcIdentity(directory);

  if (existing) {
    return existing;
  }

  await publishIdentity(directory, false);

  const published = await readIpcIdentity(directory);

  if (!published) {
    throw new Error('private_ipc_required');
  }

  return published;
}

export function rotateIpcIdentity(directory: string) {
  return publishIdentity(directory, true);
}
