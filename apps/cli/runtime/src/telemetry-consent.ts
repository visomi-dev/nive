import { lstat, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { isPrivateFile, openNewPrivateFile, requirePrivateDirectory } from './private-path';

const preference = 'telemetry-enabled';

export async function runtimeTelemetryEnabled(directory: string): Promise<boolean> {
  if (!isAbsolute(directory)) {
    return false;
  }

  try {
    const path = join(directory, preference);
    const info = await lstat(path);

    const privateFile = await isPrivateFile(path, info);

    return info.size === 0 && privateFile;
  } catch {
    return false;
  }
}

export function doNotTrack(): boolean {
  return process.env['DO_NOT_TRACK'] === '1';
}

export async function runTelemetryCommand(args: string[], directory: string, signal?: AbortSignal): Promise<number> {
  const [command] = args;

  if (args.length !== 1 || !['enable', 'disable', 'status'].includes(command)) {
    throw new Error('usage');
  }

  const path = join(directory, preference);

  if (command === 'enable') {
    await requirePrivateDirectory(directory, signal);

    try {
      const file = await openNewPrivateFile(path, signal);

      await file.close();
    } catch (error) {
      if (error instanceof Error && error.message === 'private_path_timeout') {
        throw error;
      }

      const enabled = await runtimeTelemetryEnabled(directory);

      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !enabled) {
        throw new Error('private_telemetry_required', { cause: error });
      }
    }
  } else if (command === 'disable') {
    await requirePrivateDirectory(directory, signal);

    await rm(path, { force: true });
  }

  const enabled = await runtimeTelemetryEnabled(directory);

  if (doNotTrack()) {
    const saved = enabled ? 'enabled' : 'disabled';

    process.stdout.write(`Runtime telemetry is off because DO_NOT_TRACK=1. The saved preference is ${saved}.\n`);
  } else {
    process.stdout.write(`Runtime telemetry is ${enabled ? 'on' : 'off'}.\n`);
  }

  return 0;
}
