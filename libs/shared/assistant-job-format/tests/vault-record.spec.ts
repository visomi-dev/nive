import { expect, it } from 'vitest';

import { assistantJobKeyObjectId, decodeAssistantJobVaultRecord } from '../src';
import vector from '../fixtures/vault-record-v1.json';

function framed(metadata: string) {
  const bytes = new TextEncoder().encode(metadata);
  const result = new Uint8Array(32 + bytes.length);

  result.set(Uint8Array.from(Buffer.from(vector.rootHex, 'hex')));
  result.set(bytes, 32);

  return result;
}

it('matches the assistant job key identity and plaintext byte vector', async () => {
  await expect(assistantJobKeyObjectId(crypto, vector.coordinates)).resolves.toBe(vector.objectId);

  await expect(
    assistantJobKeyObjectId(crypto, { ...vector.coordinates, accountId: crypto.randomUUID() }),
  ).resolves.not.toBe(vector.objectId);

  const bytes = framed(vector.metadata);
  const decoded = decodeAssistantJobVaultRecord(bytes);

  try {
    expect(decoded.manifestDigest).toBe('A'.repeat(43));
    expect(decoded.originals).toEqual([
      {
        formatVersion: 1,
        documentId: '55555555-5555-4555-8555-555555555555',
        fileBytes: 13,
        nameBytes: 2,
        partCount: 1,
        sealedFileDigest: 'A'.repeat(43),
      },
    ]);
    expect(Buffer.from(decoded.root).equals(Buffer.from(vector.rootHex, 'hex'))).toBe(true);
  } finally {
    bytes.fill(0);
    decoded.root.fill(0);
  }
});

it.each([
  ' [null,[]]',
  '[null,[]] ',
  '[null,[]]extra',
  '[null,[[2,"55555555-5555-4555-8555-555555555555",13,2,1,"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]]]',
  '[null,[[1,"55555555-5555-4555-8555-555555555555",13,2,2,"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]]]',
  '[null,[[1,"55555555-5555-4555-8555-555555555555",-0,2,1,"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]]]',
  '[null,[[1,"55555555-5555-4555-8555-555555555555",13,2,1,"BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"]]]',
])('rejects malformed or non-canonical metadata', (metadata) => {
  const bytes = framed(metadata);

  try {
    expect(() => decodeAssistantJobVaultRecord(bytes)).toThrow();
  } finally {
    bytes.fill(0);
  }
});
