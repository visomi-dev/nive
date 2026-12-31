import { dataAad, type DataContext, type DataEnvelope } from '@visomi-stack/shared-db';

import { encodeBytes } from '../../src';

export async function sealJobKeyFixture(
  key: CryptoKey,
  context: DataContext,
  root: Uint8Array<ArrayBuffer>,
): Promise<DataEnvelope> {
  const metadata = new TextEncoder().encode('[null,[]]');
  const padded = new Uint8Array(4096);
  const nonce = crypto.getRandomValues(new Uint8Array(12));

  new DataView(padded.buffer).setUint32(0, root.length + metadata.length);
  padded.set(root, 4);
  padded.set(metadata, 4 + root.length);

  try {
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(dataAad(context)) },
      key,
      padded,
    );

    return {
      format: 'visomi.data',
      version: 2,
      algorithm: 'A256GCM',
      context,
      nonce: encodeBytes(nonce),
      ciphertext: encodeBytes(new Uint8Array(sealed)),
    };
  } finally {
    padded.fill(0);
  }
}
