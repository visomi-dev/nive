import { VaultError, type WrappingContext, type VaultUnlock } from '@visomi-stack/shared-db';
import {
  type BrowserVault,
  createPinMethodId,
  createPrfCredential,
  isVaultPin,
  PinUnlock,
  replicaId,
} from '@visomi-stack/web-frontend-db';

import type { ClientDatabase } from '../db/database';

import { devicePrfUnlock } from './local-unlock';
import type { VaultSession } from './vault-session';

export async function alternateGenerationIsCurrent(
  database: ClientDatabase,
  binding: WrappingContext,
  signal: AbortSignal,
) {
  const { ownerId, key } = binding;
  const storage = await database.replica(ownerId, signal);

  try {
    const pinned = await storage.pin(replicaId(ownerId, key, key.scope));

    return pinned.generation <= key.generation;
  } finally {
    storage.close();
  }
}

export class AlternateEnrollment {
  private pending = false;

  async run(...options: Parameters<typeof wrapAlternate>): Promise<void> {
    if (this.pending) {
      throw new VaultError('revision-conflict');
    }

    this.pending = true;

    try {
      await wrapAlternate(...options);
    } finally {
      this.pending = false;
    }
  }
}

async function wrapAlternate(
  vault: BrowserVault,
  database: ClientDatabase,
  primary: WrappingContext,
  options: { view: Window | null; rpId: string; signal: AbortSignal; current: () => boolean; pin?: Uint8Array },
): Promise<void> {
  const { view, signal, current, pin } = options;
  const clearPin = () => pin?.fill(0);

  signal.addEventListener('abort', clearPin, { once: true });

  try {
    if (!view?.isSecureContext || view.location.origin !== primary.origin) {
      throw new VaultError('locked');
    }

    const generationCurrent = await alternateGenerationIsCurrent(database, primary, signal);

    if (!generationCurrent) {
      throw new VaultError('primary-required');
    }

    assertEnrollmentCurrent(current);

    await wrapLocalPair(vault, view, primary, options);

    assertEnrollmentCurrent(current);
  } finally {
    signal.removeEventListener('abort', clearPin);
    clearPin();
  }
}

async function wrapLocalPair(
  vault: BrowserVault,
  view: Window,
  primary: WrappingContext,
  { rpId, signal, current, pin }: { rpId: string; signal: AbortSignal; current: () => boolean; pin?: Uint8Array },
): Promise<void> {
  if (primary.method === 'pin-argon2id') {
    const methodId = await createPrfCredential(
      {
        origin: primary.origin,
        rpId,
        credentials: view.navigator.credentials,
        crypto: view.crypto,
      },
      signal,
    );
    const binding = { ...primary, method: 'passkey-prf' as const, methodId };
    const unlock = await devicePrfUnlock(view, binding, rpId, signal);

    try {
      assertEnrollmentCurrent(current);

      await vault.addLocalAlternate(binding, unlock, signal);
    } finally {
      unlock.cancel();
    }

    return;
  }

  if (!pin || !isVaultPin(pin)) {
    throw new VaultError('pin-invalid');
  }

  const unlock = await devicePrfUnlock(view, primary, rpId, signal);
  const binding = { ...primary, method: 'pin-argon2id' as const, methodId: createPinMethodId(view.crypto) };

  try {
    assertEnrollmentCurrent(current);

    await vault.addLocalAlternate(binding, new PinUnlock(async () => Uint8Array.from(pin)), signal, unlock);
  } finally {
    unlock.cancel();
  }
}

export async function openAlternateDevice(
  vault: VaultSession,
  {
    primary,
    binding,
    rpId,
    pin,
    signal,
  }: {
    primary: WrappingContext;
    binding: WrappingContext;
    rpId: string;
    pin?: Uint8Array;
    signal: AbortSignal;
  },
) {
  const unlock = await alternateUnlock(vault, binding, rpId, signal, pin);
  const cancel = () => unlock.cancel();

  signal.addEventListener('abort', cancel, { once: true });

  try {
    signal.throwIfAborted();

    await vault.connectAlternate(primary, binding, rpId, unlock).catch((error: unknown) => {
      if (pin && error instanceof VaultError && error.code === 'corrupt') {
        throw new VaultError('pin-retry');
      }

      throw error;
    });

    signal.throwIfAborted();

    const device = await vault.device(primary, rpId, false, undefined, { primary, binding, unlock });

    signal.throwIfAborted();

    return device;
  } finally {
    cancel();
    signal.removeEventListener('abort', cancel);
  }
}

function alternateUnlock(
  vault: VaultSession,
  binding: WrappingContext,
  rpId: string,
  signal: AbortSignal,
  pin?: Uint8Array,
): VaultUnlock | Promise<VaultUnlock> {
  return pin ? new PinUnlock(async () => Uint8Array.from(pin)) : vault.deviceUnlock(binding, rpId, signal);
}

function assertEnrollmentCurrent(current: () => boolean): void {
  if (!current()) {
    throw new VaultError('stale-operation');
  }
}
