import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { stopTestPostgres } from '@visomi-stack/dev-testing/postgres';

import { gatewayCaptureFiles } from './auth-fixture-config';

export default async function teardown(): Promise<void> {
  const directory = process.env['E2E_TELEMETRY_DIR'];

  if (!directory) {
    return;
  }

  try {
    const result1 = await readFile(join(directory, 'postgres.json'), 'utf8');
    const owner = JSON.parse(result1);

    await stopTestPostgres(owner.directory, owner.compose);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  } finally {
    await Promise.all(Object.values(gatewayCaptureFiles).map((name) => rm(join(directory, name), { force: true })));
  }
}
