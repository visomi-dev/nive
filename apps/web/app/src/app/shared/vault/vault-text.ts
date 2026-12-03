import { VaultError, type DataContext } from '@visomi-stack/shared-db';
import type { BrowserVault } from '@visomi-stack/web-frontend-db';

export function decodeVaultText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export async function consumeVaultBytes<T>(
  read: Promise<Uint8Array>,
  isCurrent: () => boolean,
  consume: (bytes: Uint8Array) => T,
): Promise<T> {
  const bytes = await read;

  try {
    if (!isCurrent()) {
      throw new VaultError('stale-operation');
    }

    return consume(bytes);
  } finally {
    bytes.fill(0);
  }
}

export async function encryptVaultText(
  vault: BrowserVault,
  context: DataContext,
  value: string,
  store: boolean,
  isCurrent: () => boolean,
) {
  const bytes = new TextEncoder().encode(value);

  try {
    const operation = store ? vault.seal(context, bytes) : vault.encrypt(context, bytes);
    const envelope = await operation;

    if (!isCurrent()) {
      throw new VaultError('stale-operation');
    }

    return envelope;
  } finally {
    bytes.fill(0);
  }
}
