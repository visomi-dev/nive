import { execFileSync } from 'node:child_process';

import type { Snapshot } from './import-graph';

export function gitSnapshot(root: string, revision: string): Snapshot {
  const options = { cwd: root, timeout: 10000, maxBuffer: 32 * 1024 * 1024, stdio: 'pipe' } as const;
  const tree = execFileSync('git', ['ls-tree', '-rz', revision], { ...options, encoding: 'utf8' });
  const blobs = new Map<string, string>();
  const contents = new Map<string, string>();

  for (const entry of tree.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, type, hash] = entry.slice(0, tab).split(' ');

    if (type === 'blob' && mode.startsWith('100')) {
      blobs.set(entry.slice(tab + 1), hash);
    }
  }

  function preload(files: string[]): void {
    const hashes = [...new Set(files.map((file) => blobs.get(file)))].filter(
      (hash): hash is string => hash !== undefined && !contents.has(hash),
    );

    if (!hashes.length) {
      return;
    }

    const batch = execFileSync('git', ['cat-file', '--batch'], { ...options, input: `${hashes.join('\n')}\n` });
    let start = 0;

    for (const hash of hashes) {
      const newline = batch.indexOf(10, start);
      const [received, kind, length] = batch.toString('utf8', start, newline).split(' ');
      const end = newline + 1 + Number(length);

      if (received !== hash || kind !== 'blob' || !Number.isSafeInteger(end) || batch[end] !== 10) {
        throw new Error('cannot read Git snapshot');
      }

      contents.set(hash, batch.toString('utf8', newline + 1, end));
      start = end + 1;
    }
  }

  return {
    files: [...blobs.keys()],
    preload,
    read(file) {
      const hash = blobs.get(file);

      if (hash) {
        preload([file]);

        return contents.get(hash);
      }

      return undefined;
    },
  };
}
