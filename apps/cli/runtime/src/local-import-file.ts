import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

import { maxImportFileBytes } from '@nive/finance';

export type LocalImportFile = { path: string; before: BigIntStats };

export async function inspectLocalImportFile(path: string): Promise<LocalImportFile> {
  if (!isLocalImportPath(path)) {
    throw new Error('file_path_invalid');
  }

  try {
    const resolved = await realpath(path);
    const before = await lstat(resolved, { bigint: true });

    if (before.isFile() && before.size <= maxImportFileBytes) {
      return { path: resolved, before };
    }
  } catch {
    throw new Error('file_read_invalid');
  }

  throw new Error('file_read_invalid');
}

export async function readLocalFile({ path, before }: LocalImportFile, signal: AbortSignal): Promise<ArrayBuffer> {
  try {
    signal.throwIfAborted();

    const resolved = await realpath(path);

    if (resolved !== path) {
      throw new Error('file_read_invalid');
    }

    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));

    try {
      const opened = await handle.stat({ bigint: true });

      checkOpenedFile(before, opened);

      const bytes = await readBounded(handle, Number(opened.size), signal);
      const after = await handle.stat({ bigint: true });

      if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
        throw new Error('file_read_invalid');
      }

      return bytes;
    } finally {
      await handle.close();
    }
  } catch {
    signal.throwIfAborted();

    throw new Error('file_read_invalid');
  }
}

function checkOpenedFile(before: BigIntStats, opened: BigIntStats) {
  if (
    !opened.isFile() ||
    opened.ino !== before.ino ||
    opened.dev !== before.dev ||
    opened.size !== before.size ||
    opened.ctimeNs !== before.ctimeNs ||
    opened.mtimeNs !== before.mtimeNs
  ) {
    throw new Error('file_read_invalid');
  }
}

async function readBounded(handle: FileHandle, size: number, signal: AbortSignal) {
  const bytes = new ArrayBuffer(size);
  const view = new Uint8Array(bytes);
  let offset = 0;

  while (offset < view.length) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(view, offset, view.length - offset, offset);

    if (!bytesRead) {
      throw new Error('file_read_invalid');
    }

    offset += bytesRead;
  }

  return bytes;
}

export function isLocalImportPath(path: string) {
  return !(!isAbsolute(path) || path.includes('\0') || (process.platform === 'win32' && /^(?:\\\\|\/\/)/.test(path)));
}
