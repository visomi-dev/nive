import { lstat, opendir, realpath } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { crc32 } from 'node:zlib';

import { maxImportFileBytes, readZipDirectory } from '@nive/finance';

import { isLocalImportPath, readLocalFile, type LocalImportFile } from './local-import-file';

export const maxInvoiceBatchFiles = 2_000;
export const maxInvoiceXmlBytes = maxImportFileBytes;
export const maxInvoiceZipBytes = 50 * 1024 * 1024;
export const maxInvoiceBatchBytes = 100 * 1024 * 1024;
const maxFolderDepth = 8;

export type InvoiceSourceFile =
  | { fileName: string; kind: 'xml' | 'metadata'; bytes: ArrayBuffer }
  | { fileName: string; kind: 'ignored' | 'damaged' };

type SourceEntry =
  | { fileName: string; kind: 'ignored' | 'damaged' }
  | { fileName: string; file: LocalImportFile; hasMetadata?: boolean };
type Archive = ReturnType<typeof readZipDirectory>;
type DocumentType = 'xml' | 'metadata' | 'ignored';

const hidden = (name: string) => name.startsWith('.') || name === '__MACOSX';
const isZip = (name: string) => extname(name).toLowerCase() === '.zip';

function documentType(name: string): DocumentType {
  switch (extname(name).toLowerCase()) {
    case '.xml':
      return 'xml';
    case '.txt':
      return 'metadata';
    default:
      return 'ignored';
  }
}

function archiveDocument(entry: Archive[number]) {
  const parts = entry.name.split(/[/\\]/);
  const file = parts.at(-1) ?? '';

  return entry.directory || entry.symlink || parts.length > maxFolderDepth + 1 || parts.some(hidden) || !file
    ? 'ignored'
    : documentType(file);
}

export async function openInvoiceBatchSource(path: string, signal: AbortSignal) {
  signal.throwIfAborted();

  if (!isLocalImportPath(path)) {
    throw new Error('sat_path_invalid');
  }

  const root = await realpath(path)
    .then(async (resolved) => {
      const before = await lstat(resolved, { bigint: true });

      return { path: resolved, before };
    })
    .catch(() => {
      signal.throwIfAborted();

      throw new Error('sat_path_invalid');
    });
  const entries: SourceEntry[] = [];
  let count = 0;
  let expanded = 0;

  function countEntries(size: number) {
    count += size;

    if (count > maxInvoiceBatchFiles) {
      throw new Error('sat_file_limit');
    }
  }

  function countBytes(size: number) {
    expanded += size;

    if (expanded > maxInvoiceBatchBytes) {
      throw new Error('sat_expanded_limit');
    }
  }

  async function addZip(file: LocalImportFile, fileName: string, required: boolean) {
    if (file.before.size > maxInvoiceZipBytes) {
      throw new Error('sat_zip_limit');
    }

    let archive: Archive;

    try {
      const bytes = await readLocalFile(file, signal);

      archive = readZipDirectory(bytes, {
        entries: maxInvoiceBatchFiles - count,
        expandedBytes: maxInvoiceBatchBytes - expanded,
        allowInvalidNames: true,
      });
    } catch (error) {
      signal.throwIfAborted();

      if (error instanceof Error && error.message === 'zip_entries_limit') {
        throw new Error('sat_file_limit', { cause: error });
      }

      if (error instanceof Error && error.message === 'zip_expanded_limit') {
        throw new Error('sat_expanded_limit', { cause: error });
      }

      if (required) {
        throw new Error('sat_zip_invalid', { cause: error });
      }

      entries.push({ fileName, kind: 'damaged' });

      return;
    }

    countEntries(archive.length);

    for (const entry of archive) {
      countBytes(entry.size);

      if (archiveDocument(entry) === 'xml' && entry.size > maxInvoiceXmlBytes) {
        throw new Error('sat_xml_limit');
      }
    }

    entries.push({ fileName, file, hasMetadata: archive.some((entry) => archiveDocument(entry) === 'metadata') });
  }

  async function walk(folder: LocalImportFile, prefix: string, depth: number) {
    signal.throwIfAborted();

    const directory = await openInvoiceDirectory(folder);

    for await (const dirent of directory) {
      signal.throwIfAborted();
      countEntries(1);

      const fileName = prefix + dirent.name;

      if (hidden(dirent.name) || dirent.isSymbolicLink()) {
        entries.push({ fileName, kind: 'ignored' });

        continue;
      }

      const entryPath = join(folder.path, dirent.name);
      const stat = await lstat(entryPath, { bigint: true }).catch(() => undefined);

      if (!stat) {
        entries.push({ fileName, kind: 'damaged' });
      } else if (stat.isDirectory() && depth < maxFolderDepth) {
        await walk({ path: entryPath, before: stat }, `${fileName}/`, depth + 1);
      } else if (stat.isFile() && isZip(fileName)) {
        await addZip({ path: entryPath, before: stat }, fileName, false);
      } else if (stat.isFile() && documentType(fileName) !== 'ignored') {
        if (documentType(fileName) === 'xml' && stat.size > maxInvoiceXmlBytes) {
          throw new Error('sat_xml_limit');
        }

        countBytes(Number(stat.size));
        entries.push({ fileName, file: { path: entryPath, before: stat } });
      } else {
        entries.push({ fileName, kind: 'ignored' });
      }
    }
  }

  if (root.before.isDirectory()) {
    await walk(root, '', 0);
  } else if (root.before.isFile() && (isZip(path) || isZip(root.path))) {
    await addZip(root, basename(root.path), true);
  } else {
    throw new Error('sat_path_invalid');
  }

  signal.throwIfAborted();
  entries.sort((a, b) => a.fileName.localeCompare(b.fileName));

  async function* documents(only?: 'xml' | 'metadata'): AsyncGenerator<InvoiceSourceFile> {
    for (const entry of entries) {
      signal.throwIfAborted();

      if ('kind' in entry) {
        if (only !== 'metadata') {
          yield entry;
        }

        continue;
      }

      const { file, fileName } = entry;
      const zip = entry.hasMetadata !== undefined;
      const kind = documentType(fileName);

      if (zip ? only === 'metadata' && !entry.hasMetadata : only && only !== kind) {
        continue;
      }

      const bytes = await readLocalFile(file, signal).catch((error: unknown) => {
        signal.throwIfAborted();

        if (file === root || (zip && only === 'metadata')) {
          throw new Error('sat_zip_invalid', { cause: error });
        }

        return undefined;
      });

      if (!bytes) {
        yield { fileName, kind: 'damaged' };

        continue;
      }

      if (zip) {
        yield* archiveDocuments(fileName, bytes, signal, only);
      } else if (kind !== 'ignored') {
        yield { fileName, kind, bytes };
      }
    }
  }

  return { path: root.path, documents };
}

async function openInvoiceDirectory({ path, before }: LocalImportFile) {
  const resolved = await realpath(path);

  if (resolved !== path) {
    throw new Error('sat_path_invalid');
  }

  const directory = await opendir(path).catch((error: unknown) => {
    throw new Error('sat_path_invalid', { cause: error });
  });
  const current = await lstat(path, { bigint: true }).catch(() => undefined);

  if (!current?.isDirectory() || current.dev !== before.dev || current.ino !== before.ino) {
    await directory.close();

    throw new Error('sat_path_invalid');
  }

  return directory;
}

function* archiveDocuments(
  zipName: string,
  bytes: ArrayBuffer,
  signal: AbortSignal,
  only?: 'xml' | 'metadata',
): Generator<InvoiceSourceFile> {
  const entries = readZipDirectory(bytes, {
    entries: maxInvoiceBatchFiles,
    expandedBytes: maxInvoiceBatchBytes,
    allowInvalidNames: true,
  });

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    signal.throwIfAborted();
    const fileName = `${zipName}/${entry.name}`;
    const kind = archiveDocument(entry);

    if (kind === 'ignored') {
      if (only !== 'metadata') {
        yield { fileName, kind };
      }

      continue;
    }

    if (only && only !== kind) {
      continue;
    }

    let data: Uint8Array;

    try {
      data = entry.read();

      if (crc32(data) !== entry.crc32) {
        throw new Error('zip_invalid');
      }
    } catch {
      yield { fileName, kind: 'damaged' };

      continue;
    }

    yield { fileName, kind, bytes: Uint8Array.from(data).buffer };
  }
}
