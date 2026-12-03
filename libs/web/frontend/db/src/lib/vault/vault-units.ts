import {
  keyDomainId,
  vaultUnitId,
  type DataContext,
  type DataEnvelope,
  type VaultStorage,
} from '@visomi-stack/shared-db';

import type { WebCryptoCipher } from '../crypto/cipher';

export async function openVaultUnit(
  crypto: WebCryptoCipher,
  key: CryptoKey,
  context: DataContext,
  envelope: DataEnvelope,
  current: () => void,
): Promise<Uint8Array> {
  const plaintext = await crypto.open(key, context, envelope);

  try {
    current();

    return plaintext;
  } catch (error) {
    plaintext.fill(0);

    throw error;
  }
}

export async function sealVaultUnit({
  storage,
  crypto,
  ownerId,
  context,
  key,
  plaintext,
  persist,
  current,
}: {
  storage: VaultStorage;
  crypto: WebCryptoCipher;
  ownerId: string;
  context: DataContext;
  key: CryptoKey;
  plaintext: Uint8Array;
  persist: boolean;
  current: () => void;
}): Promise<DataEnvelope> {
  const copy = Uint8Array.from(plaintext);

  try {
    // The primary row accounts for all current-generation encryptions.
    await storage.reserveEncryption(keyDomainId(ownerId, context.key), 1_048_576);

    current();
    const envelope = await crypto.seal(key, context, copy);

    current();

    if (persist) {
      await storage.putUnit(vaultUnitId(ownerId, context), context.revision - 1, envelope);

      current();
    }

    return envelope;
  } finally {
    copy.fill(0);
  }
}
