import {
  layout,
  maxDocumentBytes,
  maxDocumentNameBytes,
  maxPartPlaintextBytes,
  packDocument,
  unpackDocument,
} from './document-framing';
import {
  boundedInt,
  clearOwnedBytes,
  digestText,
  formatOperation,
  jobCoordinates,
  protocolId,
  requireFormat,
  sha256,
  type Bytes,
  type JobContext,
} from './encoding';
import { openEnvelope, sealEnvelope, sealOverheadBytes, type JobRoot } from './envelope';

export type DocumentEntry = Readonly<{
  documentId: string;
  fileBytes: number;
  nameBytes: number;
  partCount: number;
  sealedFileDigest: string;
}>;

type DocumentLayout = ReturnType<typeof layout>;

export function parseDocumentEntry(tuple: readonly unknown[]): DocumentEntry {
  requireFormat(tuple.length === 5);
  const [id, fileLength, nameLength, count, digest] = tuple;
  const fileBytes = boundedInt(fileLength, 0, maxDocumentBytes);
  const nameBytes = boundedInt(nameLength, 0, maxDocumentNameBytes);
  const { partCount } = layout(fileBytes, nameBytes);

  requireFormat(count === partCount);

  return { documentId: protocolId(id), fileBytes, nameBytes, partCount, sealedFileDigest: digestText(digest) };
}

export function documentTuple(entry: DocumentEntry) {
  return [entry.documentId, entry.fileBytes, entry.nameBytes, entry.partCount, entry.sealedFileDigest] as const;
}

function partLayout(dimensions: DocumentLayout, index: number) {
  const offset = index * maxPartPlaintextBytes;
  const length = Math.min(maxPartPlaintextBytes, dimensions.packedBytes - offset);

  return { offset, length, sealedOffset: offset + index * sealOverheadBytes };
}

function partCoordinates(
  job: ReturnType<typeof jobCoordinates>,
  documentId: string,
  dimensions: DocumentLayout,
  index: number,
  length: number,
) {
  return [
    'document-part',
    ...job,
    documentId,
    index + 1,
    dimensions.partCount,
    length,
    dimensions.packedBytes,
  ] as const;
}

function joinParts(parts: readonly Uint8Array[], dimensions: DocumentLayout): Bytes {
  requireFormat(Array.isArray(parts) && parts.length === dimensions.partCount);
  const sealed = new Uint8Array(dimensions.sealedBytes);

  for (let index = 0; index < dimensions.partCount; index++) {
    const part: Uint8Array | undefined = parts[index];
    const { length, sealedOffset } = partLayout(dimensions, index);

    requireFormat(part instanceof Uint8Array && part.byteLength === length + sealOverheadBytes);
    sealed.set(part, sealedOffset);
  }

  return sealed;
}

export function sealDocument(
  crypto: Crypto,
  root: JobRoot,
  context: JobContext & Readonly<{ documentId: string }>,
  file: Uint8Array,
  name: string,
): Promise<{ entry: DocumentEntry; parts: Bytes[] }> {
  return formatOperation(async () => {
    const job = jobCoordinates(context);
    const documentId = protocolId(context.documentId);
    const { packed, fileBytes, nameBytes, ...dimensions } = packDocument(file, name);
    const parts: Bytes[] = [];

    try {
      for (let index = 0; index < dimensions.partCount; index++) {
        const { offset, length } = partLayout(dimensions, index);
        const coordinates = partCoordinates(job, documentId, dimensions, index, length);
        const part = await sealEnvelope(crypto, root, coordinates, packed.subarray(offset, offset + length));

        parts.push(part);
      }
    } finally {
      clearOwnedBytes(packed);
    }

    const sealedFileDigest = await sha256(crypto, joinParts(parts, dimensions));

    return { entry: { documentId, fileBytes, nameBytes, partCount: dimensions.partCount, sealedFileDigest }, parts };
  });
}

/** Returns a complete file only after every slot, tag, the manifest digest and framing verify. */
export function openDocument(
  crypto: Crypto,
  root: JobRoot,
  expected: JobContext,
  entry: DocumentEntry,
  parts: readonly Uint8Array[],
): Promise<{ name: string; file: Bytes }> {
  return formatOperation(async () => {
    const job = jobCoordinates(expected);
    const { documentId, fileBytes, nameBytes, sealedFileDigest } = parseDocumentEntry(documentTuple(entry));
    const dimensions = layout(fileBytes, nameBytes);
    // Use the same owned ciphertext for digest verification and decryption.
    const sealed = joinParts(parts, dimensions);
    const actualDigest = await sha256(crypto, sealed);

    requireFormat(actualDigest === sealedFileDigest);
    const packed = new Uint8Array(dimensions.packedBytes);

    try {
      for (let index = 0; index < dimensions.partCount; index++) {
        const { offset, length, sealedOffset } = partLayout(dimensions, index);
        const coordinates = partCoordinates(job, documentId, dimensions, index, length);
        const part = sealed.subarray(sealedOffset, sealedOffset + length + sealOverheadBytes);
        const plaintext = await openEnvelope(crypto, root, coordinates, part);

        try {
          packed.set(plaintext, offset);
        } finally {
          clearOwnedBytes(plaintext);
        }
      }

      return unpackDocument(packed, fileBytes, nameBytes);
    } finally {
      clearOwnedBytes(packed);
    }
  });
}
