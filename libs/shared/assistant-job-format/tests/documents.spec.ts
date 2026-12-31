import { createCipheriv, createHash, hkdfSync } from 'node:crypto';

import { beforeAll, expect, test } from 'vitest';

import format from '../fixtures/format-v1.json';
import {
  AssistantJobFormatError,
  documentLayout,
  importJobRoot,
  maxDocumentBytes,
  openDocument,
  openInputManifest,
  sealDocument,
  sealInputManifest,
  type DocumentEntry,
  type JobRoot,
} from '../src/index';

import { fromHex } from './vectors';

const crypto = globalThis.crypto;
const context = format.context;
const manifestContext = { ...context, inputRevision: format.manifest.inputRevision };
const pin = { ...manifestContext, manifestDigest: format.manifest.digest };
const entry: DocumentEntry = {
  documentId: context.documentId,
  fileBytes: format.document.fileHex.length / 2,
  nameBytes: format.document.nameBytes,
  partCount: 1,
  sealedFileDigest: format.document.digest,
};
const manifest = fromHex(format.manifest.sealedHex);
const part = fromHex(format.document.sealedHex);
const siblingId = 'cccccccc-0000-4000-8000-000000000099';
let root: JobRoot;

beforeAll(async () => {
  const key = await importJobRoot(crypto, fromHex(format.rootHex));

  root = key;
});

function digest(parts: readonly Uint8Array[]): string {
  const hash = createHash('sha256');

  for (const bytes of parts) {
    hash.update(bytes);
  }

  return hash.digest('base64url');
}

function referenceSeal(
  vector: typeof format.document | typeof format.manifest,
  plaintext: Uint8Array,
  change?: { index: number; value: string | number },
): Uint8Array<ArrayBuffer> {
  const salt = Buffer.from(vector.saltHex, 'hex');
  const nonce = Buffer.from(vector.nonceHex, 'hex');
  const info = JSON.parse(vector.info) as (string | number)[];
  const aad = JSON.parse(vector.aad) as (string | number)[];

  if (change) {
    info[change.index] = change.value;
    aad[change.index] = change.value;
  }

  const key = Buffer.from(hkdfSync('sha256', Buffer.from(format.rootHex, 'hex'), salt, JSON.stringify(info), 32));
  const cipher = createCipheriv('aes-256-gcm', key, nonce);

  cipher.setAAD(Buffer.from(JSON.stringify(aad)));

  return new Uint8Array(
    Buffer.concat([Buffer.from([1]), salt, nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]),
  );
}

test.each(format.layouts)('seals and opens the exact layout for $fileBytes file bytes', async (expected) => {
  const original = new Uint8Array(expected.fileBytes);

  if (original.length) {
    original[0] = 11;
    original[original.length - 1] = 13;
  }

  const name = 'x'.repeat(expected.nameBytes);
  const { entry: sealedEntry, parts } = await sealDocument(crypto, root, context, original, name);

  expect(parts).toHaveLength(expected.partCount);
  expect(parts.reduce((total, bytes) => total + bytes.length, 0)).toBe(expected.sealedBytes);
  expect(
    parts.every((bytes, index) => bytes.length === Math.min(1_048_531, expected.packedBytes - index * 1_048_531) + 45),
  ).toBe(true);
  const opened = await openDocument(crypto, root, context, sealedEntry, parts);

  expect(opened.name === name && opened.file.length === original.length).toBe(true);
  expect(opened.file.every((byte, index) => byte === original[index])).toBe(true);
});

test('validates file caps, UTF-8 byte lengths, and preserves Unicode exactly', async () => {
  expect(() => documentLayout(maxDocumentBytes + 1, '')).toThrow(AssistantJobFormatError);

  await expect(sealDocument(crypto, root, context, new Uint8Array(maxDocumentBytes + 1), '')).rejects.toThrow(
    AssistantJobFormatError,
  );

  expect(() => documentLayout(0, 'é'.repeat(513))).toThrow(AssistantJobFormatError);
  expect(() => documentLayout(-0, '')).toThrow(AssistantJobFormatError);
  expect(() => documentLayout(0, String.fromCharCode(0xd800))).toThrow(AssistantJobFormatError);
  const name = `${String.fromCharCode(0xfeff)}é`;
  const { entry: sealedEntry, parts } = await sealDocument(crypto, root, context, new Uint8Array(), name);
  const opened = await openDocument(crypto, root, context, sealedEntry, parts);

  expect(opened.name === name).toBe(true);
});

test.each([
  ['version', 0],
  ['salt', 1],
  ['nonce', 17],
  ['ciphertext', 29],
  ['tag', part.length - 1],
] as const)('rejects a changed %s even if the expected digest matches', async (_field, index) => {
  const changed = Uint8Array.from(part);

  changed[index] ^= 1;

  await expect(
    openDocument(crypto, root, context, { ...entry, sealedFileDigest: digest([changed]) }, [changed]),
  ).rejects.toThrow(AssistantJobFormatError);
});

test.each([
  ['format label', 0, 'visomi.assistant-job-other'],
  ['context version', 1, 2],
  ['purpose', 2, 'checkpoint'],
  ['account', 3, siblingId],
  ['job', 4, siblingId],
  ['document', 5, siblingId],
  ['part index', 6, 2],
  ['part count', 7, 2],
  ['part length', 8, part.length - 44],
  ['packed length', 9, part.length - 44],
] as const)('rejects a seal with a different %s coordinate', async (_field, index, value) => {
  const changed = referenceSeal(format.document, fromHex(format.document.plaintextHex), { index, value });

  await expect(
    openDocument(crypto, root, context, { ...entry, sealedFileDigest: digest([changed]) }, [changed]),
  ).rejects.toThrow(AssistantJobFormatError);
});

test('rejects corrupted ciphertext digests, file framing and malformed UTF-8', async () => {
  const changed = Uint8Array.from(part);

  changed[29] ^= 1;

  await expect(openDocument(crypto, root, context, entry, [changed])).rejects.toThrow(AssistantJobFormatError);

  for (const offset of [3, 5, 6]) {
    const plaintext = fromHex(format.document.plaintextHex);

    plaintext[offset] = 0xff;
    const sealed = referenceSeal(format.document, plaintext);

    await expect(
      openDocument(crypto, root, context, { ...entry, sealedFileDigest: digest([sealed]) }, [sealed]),
    ).rejects.toThrow(AssistantJobFormatError);
  }
});

test('returns no partial plaintext for missing, extra, reordered, truncated or swapped parts', async () => {
  const whole = new Uint8Array(2 * 1_048_531 - 6);
  const first = await sealDocument(crypto, root, context, whole, '');
  const sibling = await sealDocument(crypto, root, { ...context, documentId: siblingId }, whole, '');
  const [head, tail] = first.parts;
  const cases = [
    [head],
    [head, tail, tail],
    [tail, head],
    [head, tail.slice(0, -1)],
    [head, sibling.parts[1]],
    [head, head],
  ];

  for (const parts of cases) {
    let delivered = false;
    const opened = openDocument(crypto, root, context, { ...first.entry, sealedFileDigest: digest(parts) }, parts).then(
      () => {
        delivered = true;
      },
    );

    await expect(opened).rejects.toThrow(AssistantJobFormatError);

    expect(delivered).toBe(false);
  }
});

test('rejects the wrong root, account, job and document', async () => {
  const wrongRoot = await importJobRoot(crypto, new Uint8Array(32).fill(1));
  const cases = [
    openDocument(crypto, wrongRoot, context, entry, [part]),
    openDocument(crypto, root, { ...context, accountId: siblingId }, entry, [part]),
    openDocument(crypto, root, { ...context, jobId: siblingId }, entry, [part]),
    openDocument(crypto, root, context, { ...entry, documentId: siblingId }, [part]),
  ];

  await Promise.all(cases.map((operation) => expect(operation).rejects.toThrow(AssistantJobFormatError)));
});

test('opens only the pinned manifest at the expected revision and preserves document order', async () => {
  const entries = [{ ...entry, documentId: siblingId }, entry];
  const { sealed, manifestDigest } = await sealInputManifest(crypto, root, manifestContext, entries);
  const opened = await openInputManifest(crypto, root, { ...manifestContext, manifestDigest }, sealed);

  expect(JSON.stringify(opened) === JSON.stringify(entries)).toBe(true);

  await expect(openInputManifest(crypto, root, pin, sealed)).rejects.toThrow(AssistantJobFormatError);

  await expect(openInputManifest(crypto, root, { ...pin, inputRevision: 2 }, manifest)).rejects.toThrow(
    AssistantJobFormatError,
  );

  await expect(sealInputManifest(crypto, root, manifestContext, [entry, entry])).rejects.toThrow(
    AssistantJobFormatError,
  );
});

test('rejects authenticated noncanonical, malformed and oversized manifest values', async () => {
  const canonical = Buffer.from(format.manifest.plaintextHex, 'hex').toString('utf8');
  const cases = [
    ` ${canonical}`,
    canonical.replace(',4,', ',4e0,'),
    canonical.replace(',4,', ',"4",'),
    canonical.replace(entry.documentId, entry.documentId.toUpperCase()),
    canonical.replace(entry.sealedFileDigest, `${entry.sealedFileDigest}=`),
    canonical.replace(entry.sealedFileDigest, `${entry.sealedFileDigest.slice(0, -1)}B`),
    canonical.replace(',1,', ',2,'),
    canonical.replace(',4,', ',-0,'),
    canonical.replace(',4,', ',2147483648,'),
    canonical.replace(',4,', ',4,null,'),
    `[${canonical.slice(1, -1)},${canonical.slice(1)}`,
    String.fromCharCode(0xfeff) + canonical,
    ' '.repeat(65_537),
  ];

  for (const text of cases) {
    const sealed = referenceSeal(format.manifest, Buffer.from(text));
    const expected = { ...pin, manifestDigest: digest([sealed]) };

    await expect(openInputManifest(crypto, root, expected, sealed)).rejects.toThrow(AssistantJobFormatError);
  }

  const tooManyBytes = Array.from({ length: 700 }, (_, index) => ({
    ...entry,
    documentId: `cccccccc-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
    fileBytes: 10_000_000,
    nameBytes: 1_024,
    partCount: 10,
  }));

  await expect(sealInputManifest(crypto, root, manifestContext, tooManyBytes)).rejects.toThrow(AssistantJobFormatError);
});
