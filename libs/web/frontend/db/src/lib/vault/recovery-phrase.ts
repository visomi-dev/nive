import { argon2id } from 'hash-wasm';

import { effLargeWordlist } from './eff-large-wordlist';
import { vaultArgon2idParameters } from './pin';

export function generateRecoveryPassphrase(crypto: Crypto, count: 6 | 12 = 6): string {
  const words: string[] = [];
  const sample = new Uint16Array(1);
  const limit = 65536 - (65536 % effLargeWordlist.length);

  while (words.length < count) {
    const [value] = crypto.getRandomValues(sample);

    if (value < limit) {
      words.push(effLargeWordlist[value % effLargeWordlist.length]);
    }
  }

  return words.join(' ');
}

export function normalizePassphrase(phrase: string): string {
  return phrase.trim().toLowerCase().replaceAll(/\s+/g, ' ');
}

export function checkRecoveryWords(phrase: string) {
  const normalized = normalizePassphrase(phrase);
  const words = normalized.split(' ');

  if (words.length !== 12) {
    return { kind: 'count' } as const;
  }

  const invalid = words.findIndex((word) => !effLargeWordlist.includes(word));

  if (invalid !== -1) {
    return { kind: 'word', position: invalid + 1 } as const;
  }

  return { kind: 'valid', normalized } as const;
}

export async function recoveryKey(phrase: string, salt: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  const password = new TextEncoder().encode(normalizePassphrase(phrase));

  try {
    const derived = await argon2id({ ...vaultArgon2idParameters, password, salt });
    const raw = Uint8Array.from(derived);

    derived.fill(0);

    try {
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);

      return key;
    } finally {
      raw.fill(0);
    }
  } finally {
    password.fill(0);
  }
}
