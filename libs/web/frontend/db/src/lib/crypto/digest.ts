import type { SyncCheckpointDigest } from '@visomi-stack/shared-db';

import { encodeBytes } from './cipher';

export function webCryptoDigest(crypto: Crypto): SyncCheckpointDigest {
  const encoder = new TextEncoder();

  return async (message) => {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(message));

    return encodeBytes(new Uint8Array(digest));
  };
}
