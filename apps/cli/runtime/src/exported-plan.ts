import { constants } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';

import { z } from 'zod';

import { maxIpcMessageBytes } from './ipc-transport';
import { writePrivateFile } from './private-path';

const exportedPlan = z.strictObject({ niveExportedPlan: z.literal(1), plan: z.json() });
const maxExportedPlanBytes = maxIpcMessageBytes + Buffer.byteLength('{"niveExportedPlan":1,"plan":}');
const legacyExport = /^(?:bootstrap|change|import)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/i;

export function writeExportedPlan(path: string, serialized: string) {
  return writePrivateFile(path, JSON.stringify({ niveExportedPlan: 1, plan: JSON.parse(serialized) as unknown }));
}

export function unwrapExportedPlan(value: unknown): unknown {
  const parsed = exportedPlan.safeParse(value);

  return parsed.success ? parsed.data.plan : value;
}

export async function readPlanForApply(path: string, directory: string) {
  const source = await realpath(path).catch(() => {
    throw new Error('invalid_plan');
  });
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw new Error('invalid_plan');
  });

  try {
    const info = await file.stat();

    if (!info.isFile() || info.size > maxExportedPlanBytes) {
      throw new Error('invalid_plan');
    }

    const contents = await file.readFile('utf8');
    const value: unknown = JSON.parse(contents);
    const exported = exportedPlan.safeParse(value);
    const generated = resolve(dirname(path)) === resolve(directory) && legacyExport.test(basename(path));

    return {
      value: exported.success ? exported.data.plan : value,
      async complete(status: string) {
        if ((!exported.success && !generated) || (status !== 'applied' && status !== 'already_applied')) {
          return;
        }

        try {
          const current = await lstat(source);

          if (
            current.dev !== info.dev ||
            current.ino !== info.ino ||
            current.ctimeMs !== info.ctimeMs ||
            current.size !== info.size
          ) {
            throw new Error('plan_cleanup_failed');
          }

          await unlink(source);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw new Error('plan_cleanup_failed', { cause: error });
          }
        }
      },
    };
  } catch (error) {
    throw new Error('invalid_plan', { cause: error });
  } finally {
    await file.close();
  }
}
