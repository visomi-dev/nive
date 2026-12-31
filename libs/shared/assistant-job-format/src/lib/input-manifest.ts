import { documentTuple, parseDocumentEntry, type DocumentEntry } from './documents';
import {
  boundedInt,
  canonicalBytes,
  clearOwnedBytes,
  digestText,
  formatOperation,
  jobCoordinates,
  requireFormat,
  sha256,
  strictUtf8,
  type Bytes,
  type JobContext,
} from './encoding';
import { copyEnvelope, openEnvelope, sealEnvelope, type JobRoot } from './envelope';

export const maxInputManifestBytes = 65_536;
const minEntryBytes = 92;

export type InputManifestContext = JobContext & Readonly<{ inputRevision: number }>;

function manifestCoordinates(context: InputManifestContext) {
  return ['input-manifest', ...jobCoordinates(context), boundedInt(context.inputRevision, 1)] as const;
}

function parseManifest(input: unknown): DocumentEntry[] {
  requireFormat(Array.isArray(input) && input.length <= Math.floor(maxInputManifestBytes / minEntryBytes));
  const seen = new Set<string>();

  return input.map((value: unknown) => {
    requireFormat(Array.isArray(value));
    const entry = parseDocumentEntry(value);

    requireFormat(!seen.has(entry.documentId));
    seen.add(entry.documentId);

    return entry;
  });
}

export function sealInputManifest(
  crypto: Crypto,
  root: JobRoot,
  context: InputManifestContext,
  entries: readonly DocumentEntry[],
): Promise<{ sealed: Bytes; manifestDigest: string }> {
  return formatOperation(async () => {
    const coordinates = manifestCoordinates(context);

    requireFormat(Array.isArray(entries) && entries.length <= Math.floor(maxInputManifestBytes / minEntryBytes));
    const tuples = Array.from(entries, documentTuple);

    parseManifest(tuples);
    const plaintext = canonicalBytes(tuples);

    try {
      requireFormat(plaintext.byteLength <= maxInputManifestBytes);
      const sealed = await sealEnvelope(crypto, root, coordinates, plaintext);
      const manifestDigest = await sha256(crypto, sealed);

      return { sealed, manifestDigest };
    } finally {
      clearOwnedBytes(plaintext);
    }
  });
}

export function openInputManifest(
  crypto: Crypto,
  root: JobRoot,
  expected: InputManifestContext & Readonly<{ manifestDigest: string }>,
  input: Uint8Array,
): Promise<DocumentEntry[]> {
  return formatOperation(async () => {
    const coordinates = manifestCoordinates(expected);
    const pinnedDigest = digestText(expected.manifestDigest);
    const sealed = copyEnvelope(input, 2, maxInputManifestBytes);
    const actualDigest = await sha256(crypto, sealed);

    requireFormat(actualDigest === pinnedDigest);
    const plaintext = await openEnvelope(crypto, root, coordinates, sealed);

    try {
      const canonical = strictUtf8.decode(plaintext);
      const entries = parseManifest(JSON.parse(canonical));

      requireFormat(JSON.stringify(entries.map(documentTuple)) === canonical);

      return entries;
    } finally {
      clearOwnedBytes(plaintext);
    }
  });
}
