import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { canonicalFinanceInput } from '@nive/finance';
import { z } from 'zod';

import { maxIpcMessageBytes } from './ipc-transport';
import { openNewPrivateFile } from './private-path';

const exportedPlan = z.strictObject({ niveExportedPlan: z.literal(1), plan: z.json() });
const maxExportedPlanBytes = maxIpcMessageBytes + Buffer.byteLength('{"niveExportedPlan":1,"plan":}');
const legacyExport = /^(?:bootstrap|change|import)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/i;
const applied = (status: string) => status === 'applied' || status === 'already_applied';
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

async function removeExport(path: string, info: Stats) {
  try {
    const current = await lstat(path);

    if (
      !current.isFile() ||
      current.dev !== info.dev ||
      current.ino !== info.ino ||
      current.ctimeMs !== info.ctimeMs ||
      current.size !== info.size
    ) {
      throw new Error('plan_cleanup_failed');
    }

    await unlink(path);
  } catch (error) {
    if (!missing(error)) {
      throw new Error('plan_cleanup_failed', { cause: error });
    }
  }
}

export async function writeExportedPlan(path: string, serialized: string, signal?: AbortSignal) {
  const contents = JSON.stringify({ niveExportedPlan: 1, plan: JSON.parse(serialized) as unknown });

  signal?.throwIfAborted();

  const file = await openNewPrivateFile(path);
  let info: Stats | undefined;

  try {
    try {
      await file.writeFile(contents, { signal });

      await file.sync();
    } finally {
      try {
        const current = await file.stat();

        info = current;
      } finally {
        await file.close();
      }
    }

    signal?.throwIfAborted();
  } catch (error) {
    if (info) {
      await removeExport(path, info);
    }

    throw error;
  }
}

export function unwrapExportedPlan(value: unknown): unknown {
  const parsed = exportedPlan.safeParse(value);

  return parsed.success ? parsed.data.plan : value;
}

async function readExport(source: string, ownerId?: number) {
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

  try {
    const info = await file.stat();

    if (!info.isFile() || info.size > maxExportedPlanBytes || (ownerId !== undefined && info.uid !== ownerId)) {
      return;
    }

    const contents = await file.readFile('utf8');
    const value: unknown = JSON.parse(contents);
    const exported = exportedPlan.safeParse(value);

    return { value: exported.success ? exported.data.plan : value, marked: exported.success, info };
  } finally {
    await file.close();
  }
}

export async function readPlanForApply(path: string, directory: string) {
  try {
    const source = await realpath(path);
    const file = await readExport(source);

    if (!file) {
      throw new Error('invalid_plan');
    }

    const generated = resolve(dirname(path)) === resolve(directory) && legacyExport.test(basename(path));

    return {
      value: file.value,
      async complete(status: string) {
        if ((file.marked || generated) && applied(status)) {
          await removeExport(source, file.info);
        }
      },
    };
  } catch (error) {
    throw new Error('invalid_plan', { cause: error });
  }
}

export async function removeMatchingExports(directory: string, plan: unknown) {
  const root = await realpath(directory).catch(() => undefined);

  if (!root) {
    return;
  }

  const contents = canonicalFinanceInput(plan);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const ownerId = process.getuid?.();

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }

    const path = join(root, entry.name);
    // Discovery can encounter anything in the runtime directory. Report failures only after a match.
    const match = await readExport(path, ownerId)
      .then((file) => {
        if (file && (file.marked || legacyExport.test(entry.name)) && canonicalFinanceInput(file.value) === contents) {
          return file;
        }
      })
      .catch(() => undefined);

    if (match) {
      const currentRoot: string = await realpath(root);

      if (currentRoot !== root) {
        throw new Error('plan_cleanup_failed');
      }

      await removeExport(path, match.info);
    }
  }
}
