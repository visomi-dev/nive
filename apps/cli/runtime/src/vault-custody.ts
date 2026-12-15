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
    storage: FileVaultStorage,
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

  static async open(storage: FileVaultStorage, binding: WrappingContext, pin: Uint8Array, signal: AbortSignal) {
    const unlock = new PinUnlock(async () => pin);
    const cancel = () => unlock.cancel();

    signal.addEventListener('abort', cancel, { once: true });
    let derived: Uint8Array | undefined;

    try {
      signal.throwIfAborted();
      const secret = await unlock.secret(binding);

      derived = secret;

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

  close() {
    this.derived?.fill(0);
    this.derived = undefined;
    this.vault.close();
    this.device.close();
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
