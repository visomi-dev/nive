import { mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { strToU8, zipSync } from 'fflate';

import {
  openInvoiceBatchSource,
  type InvoiceSourceFile,
  maxInvoiceBatchBytes,
  maxInvoiceBatchFiles,
  maxInvoiceXmlBytes,
  maxInvoiceZipBytes,
} from './invoice-batch-source';
import { folio, invoiceVault, invoiceXml, writeInvoices, zip, zipHeaders } from './invoice-batch.fixture';
import { request } from './finance-import.fixture';
import { importMcpInvoices } from './invoice-batch-mcp';
import * as localFile from './local-import-file';

let root: string;

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-invoice-source-'));

  root = directory;
});

afterEach(async () => {
  vi.restoreAllMocks();

  await rm(root, { recursive: true, force: true });
});

async function read(path = root) {
  const { documents } = await openInvoiceBatchSource(path, request.signal);

  const files: InvoiceSourceFile[] = [];

  for await (const file of documents()) {
    files.push(file);
  }

  return files;
}

it('reads folder and ZIP documents, ignores nested archives and symlinks, and never extracts files', async () => {
  const xml = invoiceXml(folio(1));

  await writeInvoices(root, {
    'a.zip': zip({ 'nested/one.xml': xml, 'nested/archive.zip': zip({ 'hidden.xml': xml }) }),
    'b.zip': zip({ 'two.xml': xml, '__MACOSX/three.xml': xml }),
    'folder/four.XML': xml,
    '.hidden.xml': xml,
    '1/2/3/4/5/6/7/8/eight.xml': xml,
    '1/2/3/4/5/6/7/8/9/nine.xml': xml,
  });

  await symlink(join(root, 'folder', 'four.XML'), join(root, 'link.xml'));

  await symlink(join(root, 'folder'), join(root, 'linked-folder'), 'dir');

  const documents = await read();

  expect(documents.filter(({ kind }) => kind === 'xml').map(({ fileName }) => fileName)).toEqual([
    '1/2/3/4/5/6/7/8/eight.xml',
    'a.zip/nested/one.xml',
    'b.zip/two.xml',
    'folder/four.XML',
  ]);
  expect(documents.filter(({ kind }) => kind === 'ignored').map(({ fileName }) => fileName)).toEqual(
    expect.arrayContaining([
      'a.zip/nested/archive.zip',
      'link.xml',
      'linked-folder',
      '.hidden.xml',
      '1/2/3/4/5/6/7/8/9',
    ]),
  );

  await expect(read(join(root, 'a.zip'))).resolves.toEqual(
    expect.arrayContaining([expect.objectContaining({ fileName: 'a.zip/nested/one.xml', kind: 'xml' })]),
  );
});

it('reads SAT ZIP entries whose local headers reserve ZIP64 sizes', async () => {
  const xml = invoiceXml(folio(1));
  const bytes = zipSync({ 'entry.xml': strToU8(xml) }, { extra: { 0xcafe: new Uint8Array(16) } });
  const { view, directory } = zipHeaders(bytes);
  const local = view.getUint32(directory + 42, true);
  const localExtra = local + 30 + view.getUint16(local + 26, true);
  const path = join(root, 'archive.zip');

  view.setUint16(localExtra, 1, true);
  view.setUint16(local + 4, 45, true);
  view.setUint32(local + 18, 0xffffffff, true);
  view.setUint32(local + 22, 0xffffffff, true);
  view.setBigUint64(localExtra + 4, BigInt(view.getUint32(directory + 24, true)), true);
  view.setBigUint64(localExtra + 12, BigInt(view.getUint32(directory + 20, true)), true);

  await writeFile(path, bytes);

  const documents = await read(path);

  expect(documents).toEqual([{ fileName: 'archive.zip/entry.xml', kind: 'xml', bytes: strToU8(xml).buffer }]);
});

it('reads SAT ZIP entries with a non-UTF-8 filename', async () => {
  const xml = invoiceXml(folio(1));
  const bytes = zip({ 'facturA.xml': xml, 'second.xml': invoiceXml(folio(2)) });
  const { view, directory } = zipHeaders(bytes);
  const local = view.getUint32(directory + 42, true);
  const path = join(root, 'archive.zip');

  // An accent stored as a single byte in a legacy Windows filename.
  bytes[local + 30 + 'factur'.length] = 0xe1;
  bytes[directory + 46 + 'factur'.length] = 0xe1;

  await writeFile(path, bytes);

  const documents = await read(path);

  expect(documents).toHaveLength(2);
  expect(documents).toContainEqual({ fileName: 'archive.zip/factur�.xml', kind: 'xml', bytes: strToU8(xml).buffer });
});

it('isolates bad CRCs and an entry that expands beyond its false declared size', async () => {
  const bytes = zip({
    'crc.xml': 'wrong CRC',
    'bomb.xml': 'a'.repeat(maxInvoiceXmlBytes + 1),
    'good.xml': invoiceXml(folio(1)),
  });
  const { view, directory } = zipHeaders(bytes);
  const bomb = directory + 46 + 'crc.xml'.length;

  view.setUint32(directory + 16, 0, true);
  view.setUint32(bomb + 24, 1, true);

  await writeFile(join(root, 'archive.zip'), bytes);

  const files = await read();

  expect(files.map(({ fileName, kind }) => ({ fileName, kind }))).toEqual([
    { fileName: 'archive.zip/bomb.xml', kind: 'damaged' },
    { fileName: 'archive.zip/crc.xml', kind: 'damaged' },
    { fileName: 'archive.zip/good.xml', kind: 'xml' },
  ]);
});

it.each(['truncated', 'encrypted', 'multi-disk', 'ZIP64'])(
  'rejects a %s ZIP directory before reading entries',
  async (variant) => {
    const bytes = zip({ 'entry.xml': invoiceXml(folio(1)) });
    const { view, directory, end } = zipHeaders(bytes);

    if (variant === 'encrypted') {
      view.setUint16(directory + 8, 1, true);
    } else if (variant === 'multi-disk') {
      view.setUint16(end + 4, 1, true);
    } else if (variant === 'ZIP64') {
      view.setUint32(directory + 20, 0xffffffff, true);
    }

    const path = join(root, 'archive.zip');

    await writeFile(path, variant === 'truncated' ? bytes.subarray(0, bytes.length - 1) : bytes);

    await expect(read(path)).rejects.toThrow('sat_zip_invalid');

    const files = await read();

    expect(files).toEqual([{ fileName: 'archive.zip', kind: 'damaged' }]);
  },
);

it('stops before a vault call or prompt when a ZIP declares too many entries or bytes', async () => {
  const { client, invoke } = invoiceVault();
  const bytes = zip({ 'entry.xml': invoiceXml(folio(1)) });
  const { view, directory, end } = zipHeaders(bytes);
  const path = join(root, 'archive.zip');
  const run = () => importMcpInvoices({ path }, client, root, request, { invoke });

  view.setUint16(end + 8, maxInvoiceBatchFiles + 1, true);
  view.setUint16(end + 10, maxInvoiceBatchFiles + 1, true);

  await writeFile(path, bytes);

  await expect(run()).resolves.toMatchObject({ error: 'sat_file_limit' });

  view.setUint16(end + 8, 1, true);
  view.setUint16(end + 10, 1, true);
  view.setUint32(directory + 24, maxInvoiceBatchBytes + 1, true);

  await writeFile(path, bytes);

  await expect(run()).resolves.toMatchObject({ error: 'sat_expanded_limit' });

  expect(invoke).not.toHaveBeenCalled();
  expect(client.elicitInput).not.toHaveBeenCalled();
});

it('shares the expanded limit across archives and loose files, including ignored ZIP entries', async () => {
  const bytes = zip({ 'ignored.bin': '' });
  const { view, directory } = zipHeaders(bytes);

  view.setUint32(directory + 24, maxInvoiceBatchBytes / 2, true);

  await writeInvoices(root, { 'first.zip': bytes, 'second.zip': bytes, 'loose.txt': 'a' });

  await expect(read()).rejects.toThrow('sat_expanded_limit');
});

it('counts damaged ZIPs against the input limit before reading the next archive', async () => {
  const paths = ['first.zip', 'second.zip', 'third.zip'].map((name) => join(root, name));

  for (const path of paths) {
    await writeFile(path, '');

    await truncate(path, maxInvoiceZipBytes);
  }

  const reads = vi.spyOn(localFile, 'readLocalFile').mockResolvedValue(new ArrayBuffer(0));

  await expect(read()).rejects.toThrow('sat_input_limit');

  expect(reads).toHaveBeenCalledTimes(2);
});

it('reads an archive once for both metadata and XML', async () => {
  const path = join(root, 'archive.zip');

  await writeFile(path, zip({ 'entry.xml': invoiceXml(folio(1)), 'status.txt': `Uuid~Estatus\n${folio(1)}~1` }));

  const reads = vi.spyOn(localFile, 'readLocalFile');
  const { documents } = await openInvoiceBatchSource(path, request.signal);
  const metadata = await documents('metadata').next();
  const xml = await documents('xml').next();

  expect(metadata.value).toMatchObject({ kind: 'metadata' });
  expect(xml.value).toMatchObject({ kind: 'xml' });
  expect(reads).toHaveBeenCalledOnce();
});

it('counts ignored directory entries and enforces the separate XML and ZIP caps', async () => {
  const directory = join(root, 'many');

  await writeInvoices(
    directory,
    Object.fromEntries(Array.from({ length: maxInvoiceBatchFiles + 1 }, (_, index) => [`.${index}`, ''])),
  );

  await expect(read(directory)).rejects.toThrow('sat_file_limit');

  await rm(directory, { recursive: true });

  const xmlPath = join(root, 'large.xml');
  const zipPath = join(root, 'large.zip');

  await writeFile(xmlPath, '');

  await truncate(xmlPath, maxInvoiceXmlBytes + 1);

  await expect(read()).rejects.toThrow('sat_xml_limit');

  await rm(xmlPath);

  await writeFile(zipPath, '');

  await truncate(zipPath, maxInvoiceZipBytes + 1);

  await expect(read(zipPath)).rejects.toThrow('sat_zip_limit');
});

it('honors an aborted signal', async () => {
  const signal = AbortSignal.abort(new Error('stopped'));

  await expect(openInvoiceBatchSource(root, signal)).rejects.toThrow('stopped');
});
