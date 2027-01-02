import {
  keyDomainId,
  vaultUnitId,
  type DataContext,
  type DataEnvelope,
  type VaultStorage,
} from '@visomi-stack/shared-db';

import type { WebCryptoCipher } from '../crypto/cipher';
import type { EncryptionUsage } from '../db/replica-memory';

import type { WriterReservations } from './writer-reservations';

export async function openVaultUnit(
  crypto: WebCryptoCipher,
  key: CryptoKey,
  context: DataContext,
  envelope: DataEnvelope,
  current: () => void,
): Promise<Uint8Array<ArrayBuffer>> {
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
  writer,
  usage,
}: {
  storage: VaultStorage;
  crypto: WebCryptoCipher;
  ownerId: string;
  context: DataContext;
  key: CryptoKey;
  plaintext: Uint8Array;
  persist: boolean;
  current: () => void;
  writer: WriterReservations;
  usage?: EncryptionUsage;
}): Promise<DataEnvelope> {
  const copy = Uint8Array.from(plaintext);

  try {
    const keyId = keyDomainId(ownerId, context.key);
    // The primary row accounts for all current-generation encryptions.
    const checkReservation = await writer.reserve(keyId, usage);

    current();
    checkReservation?.();
    const envelope = await crypto.seal(key, context, copy);

    current();
    checkReservation?.();

    if (persist) {
      await storage.putUnit(vaultUnitId(ownerId, context), context.revision - 1, envelope);

      current();
    }

    return envelope;
  } finally {
    copy.fill(0);
  }
}
