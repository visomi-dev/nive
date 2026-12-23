// Run only in CI after a failed Windows smoke test, using a disposable synthetic directory.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { win32 } from 'node:path';

import { requirePrivateDirectory } from './src/private-path';

async function diagnoseWindowsPath(): Promise<void> {
  const localAppData = process.env['LOCALAPPDATA'];

  if (!localAppData || !win32.isAbsolute(localAppData)) {
    console.error('LOCALAPPDATA must be an absolute path.');
    process.exitCode = 1;

    return;
  }

  const path = win32.join(localAppData, `Nive diag ${randomUUID()}`);

  process.env['WINDOWS_PATH_DIAGNOSTICS'] = '1';

  try {
    await requirePrivateDirectory(path);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

if (process.platform === 'win32') {
  try {
    await diagnoseWindowsPath();
  } catch {
    console.error('Windows runtime directory diagnostic could not complete.');
    process.exitCode = 1;
  }
}
