import { hkdfSync } from 'node:crypto';

import {
  deviceChallengeSchema,
  keyDomainId,
  VaultError,
  type DeviceChallenge,
  type DeviceProof,
  type KeyDomain,
  type VaultUnlock,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  BrowserVault,
  createPinMethodId,
  DeviceCustody,
  PinUnlock,
  WebCryptoCipher,
  WebCryptoDevices,
} from '@visomi-stack/web-frontend-db';

import { vaultPath, type VaultHttp } from './vault-http';
import type { RuntimeKeychain } from './vault-keychain';
import type { FileVaultStorage } from './vault-storage';

export function newBinding(api: VaultHttp, key: KeyDomain): WrappingContext {
  return {
    key,
    ownerId: api.ownerId,
    deviceId: crypto.randomUUID(),
    origin: api.origin,
    method: 'pin-argon2id',
    methodId: createPinMethodId(crypto),
  };
}

/** Owns the derived secret independently of vault state transitions that cancel individual unlocks. */
export class RuntimeCustody {
  private derived: Uint8Array | undefined;

  readonly vault: BrowserVault;
  readonly device: DeviceCustody;
  readonly devices = new WebCryptoDevices(crypto);

  private constructor(
    private readonly storage: FileVaultStorage,
    readonly binding: WrappingContext,
    derived: Uint8Array,
  ) {
    this.derived = derived;
    const unlock: VaultUnlock = {
      secret: async (context) => {
        const { ownerId, deviceId, origin, method, methodId } = this.binding;

        if (
          !this.derived ||
          context.ownerId !== ownerId ||
          context.deviceId !== deviceId ||
          context.origin !== origin ||
          context.method !== method ||
          context.methodId !== methodId
        ) {
          throw new VaultError('locked');
        }

        return Uint8Array.from(this.derived);
      },
      cancel: () => undefined,
    };

    this.vault = new BrowserVault(binding.ownerId, storage, unlock, new WebCryptoCipher(crypto));
    this.device = new DeviceCustody(storage, binding, unlock, crypto);
  }

  static async open(
    storage: FileVaultStorage,
    binding: WrappingContext,
    pin: Uint8Array,
    signal: AbortSignal,
    keychain?: RuntimeKeychain,
  ) {
    const unlock = new PinUnlock(async () => pin);
    const cancel = () => unlock.cancel();

    signal.addEventListener('abort', cancel, { once: true });
    let derived: Uint8Array | undefined;

    try {
      signal.throwIfAborted();
      const secret = await unlock.secret(binding);

      derived = secret;

      if (storage.pinWrapping === 'keychain-v2') {
        const item = await keychain?.read(binding.deviceId, signal);

        if (!item) {
          signal.throwIfAborted();

          throw new Error('keychain_unavailable');
        }

        derived = mixPin(secret, item);
        secret.fill(0);
      }

      signal.throwIfAborted();

      return new RuntimeCustody(storage, binding, derived);
    } catch (error) {
      derived?.fill(0);

      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      unlock.cancel();
      pin.fill(0);
    }
  }

  async unlockDevice(provision: boolean, signal: AbortSignal, keychain?: RuntimeKeychain) {
    const cancel = () => this.close();

    signal.addEventListener('abort', cancel, { once: true });

    try {
      signal.throwIfAborted();

      if (provision && keychain) {
        await this.protectPin(keychain, signal);
      }

      await this.device.unlock(provision);

      signal.throwIfAborted();
    } catch (error) {
      this.close();

      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async protectPin(keychain: RuntimeKeychain, signal: AbortSignal) {
    if (this.storage.pinWrapping === 'keychain-v2') {
      return;
    }

    const pin = this.derived;

    if (!pin) {
      throw new VaultError('locked');
    }

    const item = await keychain.create(this.binding.deviceId, signal);

    if (!item) {
      signal.throwIfAborted();

      if (this.storage.pinWrapping === undefined) {
        await this.storage.setPinWrapping('pin-only-v1');
      }

      return;
    }

    const next = mixPin(pin, item);
    const cipher = new WebCryptoCipher(crypto);

    try {
      signal.throwIfAborted();

      await this.storage.setPinWrapping('keychain-v2', async (envelope) => {
        signal.throwIfAborted();
        const raw = await cipher.unwrap(pin, envelope.context, envelope);

        try {
          const wrapped = await cipher.wrap(next, raw, envelope.context);

          return wrapped;
        } finally {
          raw.fill(0);
        }
      });

      signal.throwIfAborted();
      pin.fill(0);
      this.derived = next;
    } catch (error) {
      next.fill(0);

      throw error;
    }
  }

  close() {
    this.derived?.fill(0);
    this.derived = undefined;
    this.vault.close();
    this.device.close();
  }
}

function mixPin(pin: Uint8Array, keychainSecret: Buffer): Uint8Array {
  try {
    return new Uint8Array(hkdfSync('sha256', pin, keychainSecret, 'nive.runtime.pin-wrap.v2', 32));
  } finally {
    keychainSecret.fill(0);
  }
}

export async function requestProof(
  api: VaultHttp,
  key: KeyDomain,
  { deviceId, keys }: { deviceId: string; keys: DeviceChallenge['keys'] },
  prove: (challenge: DeviceChallenge) => Promise<DeviceProof>,
  signal: AbortSignal,
) {
  const raw = await api.request(`${vaultPath(key)}/devices/request`, signal, { deviceId, keys });
  const challenge = deviceChallengeSchema.parse(raw);

  if (
    challenge.ownerId !== api.ownerId ||
    challenge.deviceId !== deviceId ||
    keyDomainId(api.ownerId, challenge.key) !== keyDomainId(api.ownerId, key) ||
    challenge.keys.signing !== keys.signing ||
    challenge.keys.encryption !== keys.encryption
  ) {
    throw new VaultError('corrupt');
  }

  return prove(challenge);
}
