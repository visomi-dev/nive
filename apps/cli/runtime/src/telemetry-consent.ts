import { lstat, open, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { AccountCredentials } from './account-credential';

const preference = 'telemetry-enabled';

export async function runtimeTelemetryEnabled(directory: string): Promise<boolean> {
  if (!isAbsolute(directory)) {
    return false;
  }

  try {
    const info = await lstat(join(directory, preference));

    return info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o7777) === 0o600 && info.size === 0;
  } catch {
    return false;
  }
}

export function doNotTrack(): boolean {
  return process.env['DO_NOT_TRACK'] === '1';
}

export async function runTelemetryCommand(args: string[], directory: string): Promise<number> {
  const [command] = args;

  if (args.length !== 1 || !['enable', 'disable', 'status'].includes(command)) {
    throw new Error('usage');
  }

  const path = join(directory, preference);

  if (command === 'enable') {
    await AccountCredentials.open(directory);

    try {
      const file = await open(path, 'wx', 0o600);

      await file.close();
    } catch (error) {
      const enabled = await runtimeTelemetryEnabled(directory);

      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !enabled) {
        throw new Error('private_telemetry_required', { cause: error });
      }
    }
  } else if (command === 'disable') {
    await AccountCredentials.open(directory);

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
