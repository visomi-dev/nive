import format from '../fixtures/format-v1.json';
import handoff from '../fixtures/handoff-v1.json';
import {
  clearOwnedBytes,
  documentLayout,
  importJobRoot,
  openDocument,
  openInputManifest,
  sealDocument,
  sealInputManifest,
  unwrapJobRoot,
  wrapJobRoot,
} from '../src/index';
import { packDocument } from '../src/lib/document-framing';

export function fromHex(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(value.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}

export function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (character) => character.charCodeAt(0));
}

function equalBytes(value: Uint8Array, expected: Uint8Array): boolean {
  return value.length === expected.length && value.every((byte, index) => byte === expected[index]);
}

function check(condition: boolean, operation: string): asserts condition {
  if (!condition) {
    throw new Error(`Assistant job vector failed (${operation}).`);
  }
}

function fixedRandom(crypto: Crypto, saltHex: string, nonceHex: string): Crypto {
  const samples = [fromHex(saltHex), fromHex(nonceHex)];

  return {
    subtle: crypto.subtle,
    randomUUID: () => crypto.randomUUID(),
    getRandomValues: (target) => {
      const sample = samples.shift();

      check(sample !== undefined && target instanceof Uint8Array && target.length === sample.length, 'random bytes');
      target.set(sample);

      return target;
    },
  };
}

export async function checkVectors(crypto: Crypto): Promise<void> {
  const { context, document, manifest, layouts } = format;
  const raw = fromHex(format.rootHex);
  const root = await importJobRoot(crypto, raw);
  const file = fromHex(document.fileHex);
  const packed = packDocument(file, document.name).packed;

  check(equalBytes(packed, fromHex(document.plaintextHex)), 'pack');
  clearOwnedBytes(packed);

  for (const expected of layouts) {
    const actual = documentLayout(expected.fileBytes, 'x'.repeat(expected.nameBytes));

    check(JSON.stringify(actual) === JSON.stringify(expected), 'part layout');
  }

  const sealedDocument = await sealDocument(
    fixedRandom(crypto, document.saltHex, document.nonceHex),
    root,
    context,
    file,
    document.name,
  );
  const { entry, parts } = sealedDocument;

  check(parts.length === 1 && equalBytes(parts[0], fromHex(document.sealedHex)), 'document seal');
  check(entry.sealedFileDigest === document.digest, 'sealed file digest');

  const manifestContext = { ...context, inputRevision: manifest.inputRevision };
  const pin = await sealInputManifest(fixedRandom(crypto, manifest.saltHex, manifest.nonceHex), root, manifestContext, [
    entry,
  ]);

  check(equalBytes(pin.sealed, fromHex(manifest.sealedHex)) && pin.manifestDigest === manifest.digest, 'manifest seal');
  const entries = await openInputManifest(
    crypto,
    root,
    { ...manifestContext, manifestDigest: manifest.digest },
    fromHex(manifest.sealedHex),
  );

  check(entries.length === 1 && JSON.stringify(entries[0]) === JSON.stringify(entry), 'manifest open');
  const opened = await openDocument(crypto, root, context, entries[0], [fromHex(document.sealedHex)]);

  check(opened.name === document.name && equalBytes(opened.file, file), 'document open');

  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    fromBase64url(handoff.receiverPrivatePkcs8),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt'],
  );
  const spki = fromBase64url(handoff.receiverSpki);
  const fixedCiphertext = fromBase64url(handoff.ciphertext);
  const fixedOpened = await unwrapJobRoot(crypto, privateKey, handoff.context, fixedCiphertext);

  check(equalBytes(fixedOpened, raw), 'fixed handoff open');

  const label = new TextEncoder().encode(handoff.label);
  const wrapped = await wrapJobRoot(crypto, raw, handoff.context, spki);
  const decrypted = await crypto.subtle.decrypt({ name: 'RSA-OAEP', label }, privateKey, wrapped);
  const unwrapped = new Uint8Array(decrypted);

  check(
    wrapped.length === 384 && !equalBytes(wrapped, fixedCiphertext) && equalBytes(unwrapped, raw),
    'random handoff',
  );
  clearOwnedBytes(unwrapped);
  clearOwnedBytes(fixedOpened);
  clearOwnedBytes(raw);
  clearOwnedBytes(opened.file);
}
