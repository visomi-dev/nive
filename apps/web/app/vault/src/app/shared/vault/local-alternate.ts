import {
  type BrowserVaultUnlock,
  type BrowserVault,
  createPinMethodId,
  isVaultPin,
  PinUnlock,
  replicaId,
} from '@visomi-stack/web-frontend-db';
import { VaultError, type VaultPasskeyUse, type WrappingContext } from '@visomi-stack/shared-db';

import type { ClientDatabase } from '../db/database';

import { vaultPasskeyDirectory } from './unlock-passkeys';
import { browserPrfUnlock, devicePrfUnlock } from './local-unlock';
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
  options: AlternateOptions & { view: Window | null },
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

type AlternateOptions = {
  rpId: string;
  signal: AbortSignal;
  current: () => boolean;
  use: VaultPasskeyUse;
  pin?: Uint8Array;
};

async function wrapLocalPair(
  vault: BrowserVault,
  view: Window,
  primary: WrappingContext,
  { rpId, signal, current, use, pin }: AlternateOptions,
): Promise<void> {
  if (primary.method === 'pin-argon2id') {
    const credentials = await vaultPasskeyDirectory(view, signal);
    const combined = credentials.find((credential) => credential.combined);

    if (!combined) {
      throw new VaultError('passkey-required');
    }

    const prf = browserPrfUnlock(view, rpId);
    const context = { ...primary, method: 'passkey-prf' as const, use };
    const { binding, unlock } = await prf.forRegisteredDevice(context, [combined.credentialId], signal);

    try {
      const active = await vaultPasskeyDirectory(view, signal);

      if (active.every((item) => !(item.combined && item.credentialId === binding.methodId))) {
        throw new VaultError('passkey-not-registered');
      }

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
  const binding = {
    ...primary,
    method: 'pin-argon2id' as const,
    use: undefined,
    methodId: createPinMethodId(view.crypto),
  };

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
    credentials,
    evaluated,
    signal,
  }: {
    primary: WrappingContext;
    binding: WrappingContext;
    rpId: string;
    pin?: Uint8Array;
    credentials?: CredentialsContainer;
    evaluated?: BrowserVaultUnlock;
    signal: AbortSignal;
  },
) {
  const unlock = await (evaluated ??
    (pin ? new PinUnlock(async () => Uint8Array.from(pin)) : vault.deviceUnlock(binding, rpId, signal, credentials)));
  const cancel = () => unlock.cancel();

  signal.addEventListener('abort', cancel, { once: true });

  try {
    signal.throwIfAborted();

    await vault.connectAlternate(primary, binding, rpId, unlock);

    signal.throwIfAborted();

    const device = await vault.device(primary, rpId, false, undefined, { primary, binding, unlock });

    signal.throwIfAborted();

    return device;
  } finally {
    cancel();
    signal.removeEventListener('abort', cancel);
  }
}

function assertEnrollmentCurrent(current: () => boolean): void {
  if (!current()) {
    throw new VaultError('stale-operation');
  }
}
