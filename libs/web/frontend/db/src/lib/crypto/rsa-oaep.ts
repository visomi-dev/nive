import { CryptoContractError } from '@visomi-stack/shared-db';

/** Takes ownership of decrypted plaintext and erases it if replaced or rejected. */
export function restoreRsaOaepPlaintext(plaintext: ArrayBuffer, expectedLength: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(plaintext);

  if (bytes.length === expectedLength && bytes.length > 0) {
    return bytes;
  }

  try {
    if (bytes.length === 0 || bytes.length > expectedLength) {
      throw new CryptoContractError('key-invalid');
    }

    // A fixed plaintext length makes restoring leading zeros dropped by WebKit unambiguous.
    // WebCrypto decrypt has already verified the OAEP padding.
    const restored = new Uint8Array(expectedLength);

    restored.set(bytes, expectedLength - bytes.length);

    return restored;
  } finally {
    bytes.fill(0);
  }
}
