import { documentTuple, parseDocumentEntry, type DocumentEntry } from './documents';
import {
  AssistantJobFormatError,
  canonicalBytes,
  digestText,
  jobCoordinates,
  protocolId,
  requireFormat,
  strictUtf8,
  type Bytes,
  type JobContext,
} from './encoding';
import { maxInputManifestBytes } from './input-manifest';

export type AssistantJobVaultCoordinates = JobContext & Readonly<{ tenantId: string; vaultId: string }>;
export type AssistantJobVaultRecord = {
  /** Caller owns the returned buffer and must clear it after use. */
  root: Bytes;
  manifestDigest: string | null;
  originals: (DocumentEntry & { formatVersion: 1 })[];
};

export async function assistantJobKeyObjectId(crypto: Crypto, expected: AssistantJobVaultCoordinates): Promise<string> {
  const [accountId, jobId] = jobCoordinates(expected);
  const input = canonicalBytes([
    'visomi.assistant-job-key-object',
    1,
    accountId,
    protocolId(expected.tenantId),
    protocolId(expected.vaultId),
    jobId,
  ]);
  const digest = await crypto.subtle.digest('SHA-256', input);
  const hash = new Uint8Array(digest, 0, 16);

  hash[6] = (hash[6] & 15) | 128;
  hash[8] = (hash[8] & 63) | 128;

  const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function decodeAssistantJobVaultRecord(bytes: Bytes): AssistantJobVaultRecord {
  try {
    return decodeRecord(bytes);
  } catch {
    throw new AssistantJobFormatError();
  }
}

function decodeRecord(bytes: Bytes): AssistantJobVaultRecord {
  requireFormat(bytes.length > 32 && bytes.length <= 32 + maxInputManifestBytes);
  const text = strictUtf8.decode(bytes.subarray(32));
  const input: unknown = JSON.parse(text);

  requireFormat(Array.isArray(input) && input.length === 2);
  const [digest, entries]: unknown[] = input;
  const manifestDigest = digest === null ? null : digestText(digest);

  requireFormat(Array.isArray(entries));
  const ids = new Set<string>();
  const originals = entries.map((entry: unknown) => {
    requireFormat(Array.isArray(entry) && entry[0] === 1);
    const document = parseDocumentEntry(entry.slice(1));

    requireFormat(!ids.has(document.documentId));
    ids.add(document.documentId);

    return { formatVersion: 1 as const, ...document };
  });

  requireFormat(text === JSON.stringify([manifestDigest, originals.map((entry) => [1, ...documentTuple(entry)])]));

  return { root: bytes.slice(0, 32), manifestDigest, originals };
}
