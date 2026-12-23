import {
  keyDomainId,
  recoveryCopyAad,
  recoveryCopySchema,
  VaultError,
  type KeyDomain,
  type RecoveryCopy,
} from '@visomi-stack/shared-db';

import { decodeBytes, encodeBytes } from '../crypto/cipher';

import { checkRecoveryWords, generateRecoveryPassphrase, normalizePassphrase, recoveryKey } from './recovery-phrase';

type CopyBinding = Pick<RecoveryCopy, 'origin' | 'recipient' | 'signer' | 'membership'>;

export async function writeRecoveryCopy(
  binding: CopyBinding,
  bytes: Uint8Array<ArrayBuffer>,
  words?: string,
): Promise<{ copy: RecoveryCopy; passphrase: string }> {
  if (!bytes.length || bytes.length > 8192) {
    throw new VaultError('corrupt');
  }

  let passphrase: string;

  if (words === undefined) {
    passphrase = generateRecoveryPassphrase(crypto, 12);
  } else {
    const checked = checkRecoveryWords(words);

    if (checked.kind !== 'valid') {
      throw new VaultError('recovery-required');
    }

    passphrase = checked.normalized;
  }

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const header = {
    ...binding,
    format: 'visomi.vault-recovery-copy' as const,
    version: 1 as const,
    identityBytes: bytes.length,
    salt: encodeBytes(salt),
    nonce: encodeBytes(nonce),
  };
  const key = await recoveryKey(passphrase, salt, 'encrypt');
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(recoveryCopyAad(header)) },
    key,
    bytes,
  );

  return {
    copy: recoveryCopySchema.parse({ ...header, ciphertext: encodeBytes(new Uint8Array(ciphertext)) }),
    passphrase,
  };
}

export async function readRecoveryCopy(
  input: unknown,
  expected: { key: Omit<KeyDomain, 'generation'>; origin: string; ownerId: string },
  passphrase: string,
) {
  try {
    if (passphrase.length > 256 || normalizePassphrase(passphrase).split(' ').length !== 12) {
      throw new VaultError('recovery-required');
    }

    const copy = recoveryCopySchema.parse(input);
    const { recipient, signer, membership } = copy;

    if (
      copy.origin !== expected.origin ||
      recipient.ownerId !== expected.ownerId ||
      keyDomainId(expected.ownerId, recipient.key) !==
        keyDomainId(expected.ownerId, { ...expected.key, generation: recipient.key.generation })
    ) {
      throw new VaultError('recovery-required');
    }

    const key = await recoveryKey(passphrase, decodeBytes(copy.salt, 16), 'decrypt');
    const iv = decodeBytes(copy.nonce, 12);
    const ciphertext = decodeBytes(copy.ciphertext, copy.identityBytes + 16);
    const raw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(recoveryCopyAad(copy)) },
      key,
      ciphertext,
    );

    return { bytes: new Uint8Array(raw), recipient, signer, pin: membership };
  } catch {
    throw new VaultError('recovery-required');
  }
}
