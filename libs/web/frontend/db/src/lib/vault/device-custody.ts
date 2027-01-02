import {
  VaultError,
  vaultUnitId,
  wrappingContextSchema,
  type DataContext,
  type DataEnvelope,
  type DeliveryBinding,
  type DeviceAction,
  type DeviceChallenge,
  type DeviceDelivery,
  type MembershipHead,
  type MembershipPayload,
  type VaultStorage,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import type { BrowserVaultUnlock, VaultWrappingSecret } from '../crypto/cipher';
import { WebCryptoCipher } from '../crypto/cipher';
import { WebCryptoDevices, type DeviceIdentity } from '../crypto/devices';
import type { EncryptionUsage } from '../db/replica-memory';

import { provisionDeviceIdentity, restoreDeviceIdentity } from './identity-custody';
import { BrowserVault } from './browser-vault';

export function deviceCustodyContext(input: WrappingContext): WrappingContext {
  const value = wrappingContextSchema.parse(input);

  if (!['passkey-prf', 'pin-argon2id'].includes(value.method)) {
    throw new VaultError('unsupported-prf');
  }

  return {
    ...value,
    key: {
      product: value.key.product,
      domain: 'device-custody',
      scope: { kind: 'resource', tenantId: value.key.scope.tenantId, groupId: null, resourceId: value.deviceId },
      generation: 1,
    },
  };
}

function identityContext(binding: WrappingContext): DataContext {
  return {
    key: binding.key,
    target: binding.key.scope,
    objectId: binding.deviceId,
    schemaVersion: 1,
    revision: 1,
    kind: 'record',
    previousCheckpoint: null,
  };
}

/** Signing/decryption identity is encrypted under an independent local unlock vault, never the shared resource DEK. */
export class DeviceCustody {
  private readonly binding: WrappingContext;
  private readonly context: DataContext;
  private readonly vault: BrowserVault;
  private readonly devices: WebCryptoDevices;

  private identity: DeviceIdentity | undefined;
  private epoch = 0;

  constructor(
    private readonly storage: VaultStorage & {
      withCurrentBinding?: <T>(binding: WrappingContext, work: () => Promise<T>) => Promise<T>;
    },
    dataBinding: WrappingContext,
    unlock: BrowserVaultUnlock,
    private readonly crypto: Crypto,
    channel?: BroadcastChannel,
  ) {
    this.binding = deviceCustodyContext(dataBinding);
    this.context = identityContext(this.binding);
    this.devices = new WebCryptoDevices(crypto);
    this.vault = new BrowserVault(this.binding.ownerId, storage, unlock, new WebCryptoCipher(crypto), {
      changed: (state) => {
        if (!(state !== 'ready')) {
          return;
        }

        this.identity = undefined;
        this.epoch++;
      },
      channel,
    });
  }

  /** Prepare the same custody records for an atomic installation alongside a replacement stage. */
  static async prepare(dataBinding: WrappingContext, unlock: BrowserVaultUnlock, crypto: Crypto, signal: AbortSignal) {
    const binding = deviceCustodyContext(dataBinding);
    const cipher = new WebCryptoCipher(crypto);
    const raw = cipher.randomBytes(32);
    let secret: VaultWrappingSecret | undefined;
    let identity: DataEnvelope | undefined;

    try {
      const key = await cipher.importDataKey(raw);

      await provisionDeviceIdentity(crypto, async (bytes) => {
        signal.throwIfAborted();
        const envelope = await cipher.seal(key, identityContext(binding), bytes);

        identity = envelope;
      });

      signal.throwIfAborted();
      const unlocked = await unlock.secret(binding);

      secret = unlocked;
      signal.throwIfAborted();
      const wrapper = await cipher.wrap(secret, raw, binding);

      signal.throwIfAborted();

      if (!identity) {
        throw new VaultError('corrupt');
      }

      return { wrapper, identity };
    } finally {
      raw.fill(0);

      if (secret instanceof Uint8Array) {
        secret.fill(0);
      }
    }
  }

  get ready(): boolean {
    return Boolean(this.identity && this.vault.state === 'ready');
  }

  async unlock(
    provision: boolean | 'resume' = false,
    unlock?: BrowserVaultUnlock,
    alternate?: { primary: WrappingContext; binding: WrappingContext; unlock: BrowserVaultUnlock },
  ): Promise<void> {
    this.identity = undefined;
    // Starting the vault operation synchronously emits its initial lock. Capture before yielding to other operations.
    const unlocking = this.unlockIdentityKey(provision, unlock, alternate);
    const epoch = this.epoch;

    await unlocking;

    this.current(epoch);

    // Initial setup can be interrupted after storing the wrapper but before sealing the identity.
    const present = await (provision === 'resume'
      ? this.storage.getUnit(vaultUnitId(this.binding.ownerId, this.context))
      : undefined);

    this.current(epoch);

    if (provision === true || (provision === 'resume' && !present)) {
      const identity = await provisionDeviceIdentity(this.crypto, async (material) => {
        await this.vault.seal(this.context, material);
      });

      this.current(epoch);
      this.identity = identity;
    } else {
      const material = await this.vault.open(this.context);

      try {
        const identity = await restoreDeviceIdentity(this.crypto, material);

        this.current(epoch);
        this.identity = identity;
      } finally {
        material.fill(0);
      }
    }
  }

  async publicKeys() {
    const { identity, epoch } = this.active();
    const keys = await this.devices.publicKeys(identity);

    this.current(epoch);

    return keys;
  }

  async prove(challenge: DeviceChallenge) {
    const { identity, epoch } = this.active();

    if (
      challenge.ownerId !== this.binding.ownerId ||
      challenge.deviceId !== this.binding.deviceId ||
      challenge.key.product !== this.binding.key.product ||
      challenge.key.scope.tenantId !== this.binding.key.scope.tenantId
    ) {
      throw new VaultError('corrupt');
    }

    const proof = await this.withCurrentBinding(() => this.devices.prove(identity, challenge));

    this.current(epoch);

    return proof;
  }

  async sign(input: Omit<DeviceAction, 'signature'>) {
    const { identity, epoch } = this.active();

    if (
      input.deviceId !== this.binding.deviceId ||
      input.key.product !== this.binding.key.product ||
      input.key.scope.tenantId !== this.binding.key.scope.tenantId
    ) {
      throw new VaultError('corrupt');
    }

    const action = await this.withCurrentBinding(() => this.devices.signAction(identity, input));

    this.current(epoch);

    return action;
  }

  async signMembership(payload: MembershipPayload, prior?: MembershipHead) {
    const { identity, epoch } = this.active();

    if (
      payload.signer !== this.binding.deviceId ||
      payload.key.product !== this.binding.key.product ||
      payload.key.scope.tenantId !== this.binding.key.scope.tenantId
    ) {
      throw new VaultError('corrupt');
    }

    const record = await this.withCurrentBinding(() => this.devices.signMembership(identity, payload, prior));

    this.current(epoch);

    return record;
  }

  /** The callback may initiate network work or commit replica writes, but must never write to the vault store. */
  withCurrentBinding<T>(work: () => Promise<T>): Promise<T> {
    const { epoch } = this.active();
    const run = () => {
      this.current(epoch);

      return work();
    };

    return this.storage.withCurrentBinding ? this.storage.withCurrentBinding(this.binding, run) : run();
  }

  /** Open a contextual delivery taken from an already verified membership log. */
  async openMembership(binding: DeliveryBinding, delivery: DeviceDelivery): Promise<Uint8Array> {
    const { identity, epoch } = this.active();

    if (
      binding.ownerId !== this.binding.ownerId ||
      binding.deviceId !== this.binding.deviceId ||
      binding.key.product !== this.binding.key.product ||
      binding.key.scope.tenantId !== this.binding.key.scope.tenantId
    ) {
      throw new VaultError('corrupt');
    }

    const raw = await this.devices.open(identity.encryption.privateKey, binding, delivery);

    try {
      this.current(epoch);

      return raw;
    } catch (error) {
      raw.fill(0);

      throw error;
    }
  }

  async encryptLocalDraft(objectId: string, bytes: Uint8Array, usage?: EncryptionUsage): Promise<DataEnvelope> {
    const { epoch } = this.active();
    const envelope = await this.vault.encrypt(this.draftContext(objectId), bytes, usage);

    this.current(epoch);

    return envelope;
  }

  async decryptLocalDraft(objectId: string, envelope: DataEnvelope): Promise<Uint8Array> {
    const { epoch } = this.active();
    const bytes = await this.vault.decrypt(this.draftContext(objectId), envelope);

    try {
      this.current(epoch);

      return bytes;
    } catch (error) {
      bytes.fill(0);

      throw error;
    }
  }

  lock(): void {
    this.identity = undefined;
    this.epoch++;
    this.vault.lock();
  }

  close(): void {
    this.lock();
    this.vault.close();
  }

  private draftContext(objectId: string): DataContext {
    return { ...this.context, objectId, schemaVersion: 2 };
  }

  private unlockIdentityKey(
    provision: boolean | 'resume',
    unlock?: BrowserVaultUnlock,
    alternate?: { primary: WrappingContext; binding: WrappingContext; unlock: BrowserVaultUnlock },
  ) {
    if (alternate) {
      return this.vault.unlockLocalAlternate(
        alternate.primary,
        deviceCustodyContext(alternate.binding),
        alternate.unlock,
        true,
      );
    }

    return provision === true ? this.vault.initialize(this.binding, unlock) : this.vault.unlock(this.binding, unlock);
  }

  private active() {
    if (!this.identity || this.vault.state !== 'ready') {
      throw new VaultError('locked');
    }

    return { identity: this.identity, epoch: this.epoch };
  }

  private current(epoch: number) {
    if (epoch !== this.epoch || this.vault.state !== 'ready') {
      throw new VaultError('stale-operation');
    }
  }
}
