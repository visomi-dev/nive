import {
  AssistantJobFormatError,
  boundedInt,
  clearOwnedBytes,
  requireFormat,
  strictUtf8,
  utf8,
  type Bytes,
} from './encoding';
import { sealOverheadBytes } from './envelope';

export const maxDocumentBytes = 10_000_000;
export const maxDocumentNameBytes = 1_024;
export const maxPartPlaintextBytes = 1_048_531;
const maxSealedDocumentBytes = 10_065_536;
const headerBytes = 6;

export function layout(fileBytes: number, nameBytes: number) {
  boundedInt(fileBytes, 0, maxDocumentBytes);
  boundedInt(nameBytes, 0, maxDocumentNameBytes);
  const packedBytes = headerBytes + nameBytes + fileBytes;
  const partCount = Math.ceil(packedBytes / maxPartPlaintextBytes);
  const sealedBytes = packedBytes + partCount * sealOverheadBytes;

  requireFormat(sealedBytes <= maxSealedDocumentBytes);

  return { packedBytes, partCount, sealedBytes };
}

function encodeName(name: string): Bytes {
  requireFormat(typeof name === 'string' && name.length <= maxDocumentNameBytes);
  const bytes = utf8.encode(name);

  if (strictUtf8.decode(bytes) !== name) {
    clearOwnedBytes(bytes);

    throw new AssistantJobFormatError();
  }

  return bytes;
}

/** Calculates the exact reservation size before the caller obtains a document ID. */
export function documentLayout(fileBytes: number, name: string) {
  try {
    const encodedName = encodeName(name);
    const nameBytes = encodedName.byteLength;

    clearOwnedBytes(encodedName);

    return { fileBytes, nameBytes, ...layout(fileBytes, nameBytes) };
  } catch {
    throw new AssistantJobFormatError();
  }
}

export function packDocument(file: Uint8Array, name: string) {
  requireFormat(file instanceof Uint8Array);
  const encodedName = encodeName(name);
  const fileBytes = file.byteLength;
  const nameBytes = encodedName.byteLength;

  try {
    const dimensions = layout(fileBytes, nameBytes);
    const packed = new Uint8Array(dimensions.packedBytes);
    const header = new DataView(packed.buffer);

    header.setUint32(0, fileBytes);
    header.setUint16(4, nameBytes);
    packed.set(encodedName, headerBytes);
    packed.set(file, headerBytes + nameBytes);

    return { packed, fileBytes, nameBytes, ...dimensions };
  } finally {
    clearOwnedBytes(encodedName);
  }
}

export function unpackDocument(packed: Bytes, fileBytes: number, nameBytes: number) {
  const header = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);

  requireFormat(
    header.getUint32(0) === fileBytes &&
      header.getUint16(4) === nameBytes &&
      packed.byteLength === headerBytes + nameBytes + fileBytes,
  );
  const name = strictUtf8.decode(packed.subarray(headerBytes, headerBytes + nameBytes));

  return { name, file: packed.slice(headerBytes + nameBytes) };
}
