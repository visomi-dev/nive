import {
  CryptoContractError,
  VaultError,
  deliveryBindingSchema,
  type DeliveryBinding,
  keyDomainId,
  keyDomainSchema,
  wrappingAad,
  type KeyDomain,
  type VaultStorage,
  type WrappedKey,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import type { BrowserVaultUnlock, VaultWrappingSecret, PreparedKeyWrap, WebCryptoCipher } from '../crypto/cipher';

export function historicalBinding(current: WrappingContext, key: KeyDomain): WrappingContext {
  const parsed = keyDomainSchema.safeParse(key);

  if (
    !parsed.success ||
    parsed.data.generation >= current.key.generation ||
    keyDomainId(current.ownerId, { ...parsed.data, generation: current.key.generation }) !==
      keyDomainId(current.ownerId, current.key)
  ) {
    throw new VaultError('corrupt');
  }

  return { ...current, key: parsed.data };
}

/** Transient unwrap only. No historical raw key or plaintext survives an operation or lock. */
export async function withStoredKey<T>(
  storage: VaultStorage,
  unlock: BrowserVaultUnlock,
  crypto: WebCryptoCipher,
  { binding, current, work }: { binding: WrappingContext; current: () => void; work: (raw: Uint8Array) => Promise<T> },
): Promise<T> {
  const envelope = await storage.getKey(keyDomainId(binding.ownerId, binding.key));

  current();

  if (!envelope) {
    throw new VaultError('recovery-required');
  }

  return withUnwrappedKey(unlock, crypto, binding, { envelope, current, work });
}

export async function withUnwrappedKey<T>(
  unlock: BrowserVaultUnlock,
  crypto: WebCryptoCipher,
  binding: WrappingContext,
  {
    envelope,
    current,
    work,
    pinAttempt = false,
  }: { envelope: WrappedKey; current: () => void; work: (raw: Uint8Array) => Promise<T>; pinAttempt?: boolean },
): Promise<T> {
  let secret: VaultWrappingSecret | undefined;
  let raw: Uint8Array | undefined;

  try {
    const unlocked = await unlock.secret(binding);

    secret = unlocked;
    current();
    const unwrapped = await crypto.unwrap(secret, binding, envelope).catch((error: unknown) => {
      // A rejected PIN and a damaged PIN wrapper have the same authentication failure.
      if (pinAttempt && error instanceof CryptoContractError && error.code === 'integrity-failure') {
        throw new VaultError('pin-retry');
      }

      throw error;
    });

    raw = unwrapped;
    current();
    const result = await work(raw);

    current();

    return result;
  } finally {
    if (secret instanceof Uint8Array) {
      secret.fill(0);
    }

    raw?.fill(0);
  }
}

export async function storeHistoricalKey(
  storage: VaultStorage,
  unlock: BrowserVaultUnlock,
  crypto: WebCryptoCipher,
  { binding, supplied, current }: { binding: WrappingContext; supplied: Uint8Array; current: () => void },
): Promise<void> {
  const raw = Uint8Array.from(supplied);
  let secret: VaultWrappingSecret | undefined;

  try {
    if (raw.length !== 32) {
      throw new VaultError('corrupt');
    }

    const unlocked = await unlock.secret(binding);

    secret = unlocked;
    current();
    const wrapped = await crypto.wrap(secret, raw, binding);

    current();

    // Historical grants authenticate replay; they never allocate a new old-generation nonce budget.
    await storage.putKey(keyDomainId(binding.ownerId, binding.key), wrapped, true);

    current();
  } finally {
    if (secret instanceof Uint8Array) {
      secret.fill(0);
    }

    raw.fill(0);
  }
}

export function requireNextGeneration(current: WrappingContext, next: WrappingContext): void {
  if (
    next.key.generation <= current.key.generation ||
    wrappingAad({ ...next, key: { ...next.key, generation: current.key.generation } }) !== wrappingAad(current)
  ) {
    throw new VaultError('corrupt');
  }
}

export async function storeGenerationKey(
  storage: VaultStorage,
  unlock: BrowserVaultUnlock,
  crypto: WebCryptoCipher,
  {
    binding,
    current,
    supplied,
    exhausted = false,
    prepared,
  }: {
    binding: WrappingContext;
    current: () => void;
    supplied?: Uint8Array;
    exhausted?: boolean;
    prepared?: PreparedKeyWrap;
  },
) {
  const id = keyDomainId(binding.ownerId, binding.key);
  let secret: VaultWrappingSecret | undefined;
  let raw = supplied && Uint8Array.from(supplied);

  try {
    const existing = await storage.getKey(id);

    current();

    if (existing) {
      throw new VaultError('revision-conflict');
    }

    raw ??= crypto.randomBytes(32);
    let wrapped: WrappedKey;

    if (prepared) {
      const envelope = await prepared.wrap(raw, binding);

      wrapped = envelope;
    } else {
      const unlocked = await unlock.secret(binding);

      secret = unlocked;
      current();
      const envelope = await crypto.wrap(secret, raw, binding);

      wrapped = envelope;
    }

    const key = await crypto.importDataKey(raw);

    current();

    await storage.putKey(id, wrapped, exhausted);

    current();

    return { key, wrapped };
  } finally {
    if (secret instanceof Uint8Array) {
      secret.fill(0);
    }

    raw?.fill(0);
  }
}

export async function hasStoredHistory(
  storage: VaultStorage,
  binding: WrappingContext,
  current: () => void,
): Promise<boolean> {
  const existing = await storage.getKey(keyDomainId(binding.ownerId, binding.key));

  current();

  if (existing && wrappingAad(existing.context) !== wrappingAad(binding)) {
    throw new VaultError('corrupt');
  }

  return Boolean(existing);
}

export function verifiedDeliveryBatch(
  recipients: readonly DeliveryBinding[],
  binding: WrappingContext | undefined,
): DeliveryBinding[] {
  const parsed = deliveryBindingSchema.array().min(1).max(64).safeParse(recipients);

  if (!parsed.success || new Set(recipients.map((recipient) => recipient.deviceId)).size !== recipients.length) {
    throw new VaultError('corrupt');
  }

  if (
    !binding ||
    parsed.data.some(({ key }) => keyDomainId(binding.ownerId, key) !== keyDomainId(binding.ownerId, binding.key))
  ) {
    throw new VaultError('locked');
  }

  return parsed.data;
}
