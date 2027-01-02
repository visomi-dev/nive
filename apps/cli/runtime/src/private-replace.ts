import { rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { syncDirectory, writePrivateFile } from './private-path';

export async function replacePrivateFile(
  path: string,
  contents: string | Iterable<string>,
  afterRename?: () => void,
  beforeRename?: () => Promise<void>,
) {
  const directory = dirname(path);
  const temp = join(directory, `.${crypto.randomUUID()}.vault`);

  try {
    await writePrivateFile(temp, contents);

    await beforeRename?.();

    await rename(temp, path);

    afterRename?.();

    await syncDirectory(directory);
  } finally {
    await rm(temp, { force: true });
  }
}
