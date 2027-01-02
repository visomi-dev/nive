/* eslint-disable max-lines -- Browser key custody owns generation changes, recovery, locking and sealing. */
import {
  CryptoContractError,
  dataContextSchema,
  keyDomainId,
  isAssistantJobKeyRecord,
  wrappingAad,
  protocolIdSchema,
  deliveryBindingSchema,
  vaultUnitId,
  wrappingContextSchema,
  VaultError,
  type DataContext,
  type DataEnvelope,
  type VaultPort,
  type VaultState,
  type VaultStorage,
  type VaultPasskeyUse,
  type VaultUnlock,
  type WrappingContext,
  type DeliveryBinding,
  type DeviceDelivery,
  type ProductPolicy,
  type WrappedKey,
  type KeyDomain,
} from '@visomi-stack/shared-db';
import type { AssistantJobVaultCoordinates } from '@nive/assistant-job-format';

import type { BrowserVaultUnlock, PreparedKeyWrap, WebCryptoCipher } from '../crypto/cipher';
import type { WebCryptoDevices } from '../crypto/devices';
import type { EncryptionUsage } from '../db/replica-memory';

import {
  assertRecoveryPolicy,
  recoveryEnvelope,
  unwrapRecovery,
  withRecoverySecret,
  type RecoveryInstall,
} from './recovery';
import { readAssistantJobKey, type PullCommittedJobKey } from './assistant-job-key';
import { vaultFailureState } from './vault-failure';
import { openVaultUnit, sealVaultUnit } from './vault-units';
import { WriterReservations } from './writer-reservations';
import { LocalPasskeyEnrollment, type LocalPasskeyStorage } from './local-passkey';
import {
  hasStoredHistory,
  verifiedDeliveryBatch,
  historicalBinding,
  requireNextGeneration,
  storeGenerationKey,
  storeHistoricalKey,
  withStoredKey,
  withUnwrappedKey,
} from './stored-key';

type KeySetup = { supplied?: Uint8Array; exhausted?: boolean; unlock?: BrowserVaultUnlock; prepared?: PreparedKeyWrap };

/** One independently locked key scope; records are loaded/decrypted individually. */
export class BrowserVault implements VaultPort {
  private readonly recoveryOperations = new Set<BrowserVaultUnlock>();
  private readonly localEnrollment = new LocalPasskeyEnrollment();
  private readonly changed: (state: VaultState) => void;
  private readonly channel?: BroadcastChannel;

  private phase: VaultState = 'locked';
  private epoch = 0;
  private key: CryptoKey | undefined;
  private binding: WrappingContext | undefined;
  private closed = false;
  private primaryEnvelope: WrappedKey | undefined;

  readonly writer: WriterReservations;

  constructor(
    private readonly ownerId: string,
    private readonly storage: VaultStorage & { readonly localPasskeys?: LocalPasskeyStorage },
    private unlocker: BrowserVaultUnlock,
    private readonly crypto: WebCryptoCipher,
    options: { changed?: (state: VaultState) => void; channel?: BroadcastChannel } = {},
  ) {
    this.writer = new WriterReservations(storage);
    this.changed = options.changed ?? (() => undefined);
    this.channel = options.channel;

    if (!protocolIdSchema.safeParse(ownerId).success) {
      throw new VaultError('unavailable');
    }

    this.channel?.addEventListener('message', this.message);
  }

  get state(): VaultState {
    return this.phase;
  }

  initialize(context: WrappingContext, unlock = this.unlocker): Promise<void> {
    return this.initializeKey(context, { unlock });
  }

  /** Explicit approved recipient/recovery path; never used as an implicit fallback from unlock. */
  async install(
    context: WrappingContext,
    supplied: Uint8Array,
    unlock: BrowserVaultUnlock | PreparedKeyWrap = this.unlocker,
  ): Promise<void> {
    if (supplied.length !== 32) {
      throw new VaultError('corrupt');
    }

    return this.initializeKey(context, 'wrap' in unlock ? { supplied, prepared: unlock } : { supplied, unlock });
  }

  /** Caller verifies the signed recipient grant first. Keep current writing authority selected. */
  async installHistory(key: KeyDomain, supplied: Uint8Array, unlock = this.unlocker): Promise<void> {
    const epoch = this.epoch;
    const binding = this.retainedBinding(key);

    try {
      await storeHistoricalKey(this.storage, unlock, this.crypto, {
        binding,
        supplied,
        current: () => this.current(epoch),
      });
    } catch (error) {
      throw this.failure(error, epoch);
    }
  }

  async hasHistory(key: KeyDomain): Promise<boolean> {
    const epoch = this.epoch;

    return hasStoredHistory(this.storage, this.retainedBinding(key), () => this.current(epoch));
  }

  /** Advance a verified delivery. Pass allowPasskey only during an explicit unlock. */
  async advanceGeneration(context: WrappingContext, supplied: Uint8Array, allowPasskey = false): Promise<void> {
    const binding = this.context(context);
    const current = this.binding;

    if (!current || !this.key || supplied.length !== 32) {
      throw new VaultError('corrupt');
    }

    this.requirePrimary();
    requireNextGeneration(current, binding);

    if (binding.method === 'passkey-prf' && !allowPasskey) {
      throw new VaultError('unlock-to-update');
    }

    const epoch = this.epoch;
    const { key, wrapped } = await storeGenerationKey(this.storage, this.unlocker, this.crypto, {
      binding,
      current: () => this.current(epoch),
      supplied,
    });

    this.current(epoch);
    this.epoch++;
    this.selectKey(binding, key, wrapped);
  }

  unlock(context: WrappingContext, unlock = this.unlocker): Promise<void> {
    return this.unlockKey(context, (id) => this.storage.getKey(id), unlock);
  }

  /** Take ownership of a PIN credential only after it has authenticated the primary wrapper. */
  openWithPinKey(context: WrappingContext, unlock: BrowserVaultUnlock): Promise<void> {
    return this.unlockKey(context, (id) => this.storage.getKey(id), unlock, true, true);
  }

  async unlockLocalPasskey(context: WrappingContext): Promise<void> {
    const local = this.storage.localPasskeys;

    if (!local || context.method !== 'passkey-prf') {
      throw new VaultError('unavailable');
    }

    return this.unlockKey(context, (id) => local.get(id), this.unlocker, false);
  }

  /** Add a wrapper for the currently unlocked PIN key without exporting or sealing any data. */
  async addLocalPasskey(
    methodId: string,
    unlock: BrowserVaultUnlock,
    signal: AbortSignal,
    use: VaultPasskeyUse,
  ): Promise<WrappingContext> {
    const local = this.storage.localPasskeys;
    const original = this.primaryEnvelope;

    if (!local || original?.context.method !== 'pin-argon2id' || !this.key || this.phase !== 'ready') {
      throw new VaultError('locked');
    }

    const context = this.context({ ...original.context, method: 'passkey-prf', methodId, use });
    const epoch = this.epoch;

    return this.localEnrollment.add({
      storage: local,
      original,
      context,
      pin: this.unlocker,
      passkey: unlock,
      crypto: this.crypto,
      signal,
      current: () => this.current(epoch),
    });
  }

  /** Install both wrappers for the current resource generation and its independent device identity. */
  async addLocalAlternate(
    context: WrappingContext,
    alternate: BrowserVaultUnlock,
    signal: AbortSignal,
    primary = this.unlocker,
  ): Promise<void> {
    const storage = this.storage.localPasskeys;
    const original = this.primaryEnvelope;
    const epoch = this.epoch;

    try {
      if (!storage || !original || this.phase !== 'ready') {
        throw new VaultError('locked');
      }

      await this.localEnrollment.addPair({
        storage: this.storage,
        pairs: storage,
        original,
        context: this.context(context),
        primary,
        alternate,
        crypto: this.crypto,
        signal,
        current: () => this.current(epoch),
      });
    } finally {
      alternate.cancel();

      if (primary !== this.unlocker) {
        primary.cancel();
      }
    }
  }

  unlockLocalAlternate(
    primary: WrappingContext,
    context: WrappingContext,
    unlock: BrowserVaultUnlock,
    custody = false,
  ): Promise<void> {
    return this.unlockKey(
      context,
      async () => {
        const pair = await this.storage.localPasskeys?.getPair(primary);

        return (custody ? pair?.custody : pair?.resource)?.alternate;
      },
      unlock,
      false,
    );
  }

  async seal(context: DataContext, plaintext: Uint8Array): Promise<DataEnvelope> {
    return this.sealUnit(context, plaintext, true);
  }

  /** Prepare a unit for an independently atomic sync outbox; plaintext never enters that outbox. */
  async encrypt(context: DataContext, plaintext: Uint8Array, usage?: EncryptionUsage): Promise<DataEnvelope> {
    return this.sealUnit(context, plaintext, false, usage);
  }

  async open(context: DataContext): Promise<Uint8Array> {
    const epoch = this.epoch;
    const parsed = dataContextSchema.safeParse(context);

    if (!parsed.success) {
      throw new VaultError('corrupt');
    }

    const operation = parsed.data;

    if (isAssistantJobKeyRecord(operation)) {
      throw new VaultError('unsupported-version');
    }

    const key = this.dataKey(operation);

    try {
      const envelope = await this.storage.getUnit(vaultUnitId(this.ownerId, operation));

      this.current(epoch);

      if (!envelope) {
        throw new VaultError('unavailable');
      }

      const plaintext = await openVaultUnit(this.crypto, key, operation, envelope, () => this.current(epoch));

      return plaintext;
    } catch (error) {
      throw this.failure(error, epoch);
    }
  }

  async decrypt(context: DataContext, envelope: DataEnvelope, mode?: 'candidate'): Promise<Uint8Array> {
    if (isAssistantJobKeyRecord(context) || isAssistantJobKeyRecord(envelope.context)) {
      throw new VaultError('unsupported-version');
    }

    return this.decryptEnvelope(context, envelope, mode);
  }

  async authenticateEnvelope(envelope: DataEnvelope, mode?: 'candidate'): Promise<void> {
    const clear = await this.decryptEnvelope(envelope.context, envelope, mode);

    clear.fill(0);
  }

  async openAssistantJobKey(
    crypto: Crypto,
    expected: AssistantJobVaultCoordinates,
    pull: PullCommittedJobKey,
    signal: AbortSignal,
  ) {
    const { binding, epoch } = this;

    if (!this.key || !binding || this.closed) {
      throw new VaultError('locked');
    }

    const current = () => {
      this.current(epoch);

      if (!this.binding || wrappingAad(this.binding) !== wrappingAad(binding)) {
        throw new VaultError('stale-operation');
      }
    };

    return readAssistantJobKey(expected, {
      crypto,
      binding,
      pull,
      signal,
      current,
      decrypt: (envelope) => this.decryptEnvelope(envelope.context, envelope, 'candidate'),
    });
  }

  async deliver(recipient: DeliveryBinding, devices: WebCryptoDevices, unlock = this.unlocker) {
    const [target] = verifiedDeliveryBatch([recipient], this.key && this.binding);

    return this.withRawKey((raw) => devices.seal(raw, target), this.binding, unlock);
  }

  /** Explicit historical grant preparation; the caller signs this ciphertext in the current approval body. */
  async deliverHistory(
    recipient: DeliveryBinding,
    devices: WebCryptoDevices,
    unlock = this.unlocker,
  ): Promise<DeviceDelivery> {
    const parsed = deliveryBindingSchema.safeParse(recipient);

    if (!parsed.success) {
      throw new VaultError('corrupt');
    }

    const binding = this.retainedBinding(parsed.data.key);

    return this.withRawKey((raw) => devices.seal(raw, parsed.data), binding, unlock);
  }

  async createRecovery(policy: ProductPolicy, context: WrappingContext, recovery: VaultUnlock): Promise<WrappedKey> {
    const binding = this.context(context);

    assertRecoveryPolicy(policy, binding, this.key ? this.binding : undefined, true);
    this.recoveryOperations.add(recovery);

    try {
      const result = await this.withRawKey((raw) =>
        withRecoverySecret(recovery, binding, (secret) => this.crypto.wrap(secret, raw, binding)),
      );

      return result;
    } finally {
      this.recoveryOperations.delete(recovery);
    }
  }

  /** Explicitly verified recipient set; no cloud roster is implicitly trusted or fetched here. */
  async deliverBatch(recipients: readonly DeliveryBinding[], devices: WebCryptoDevices): Promise<DeviceDelivery[]> {
    const recipientsForKey = verifiedDeliveryBatch(recipients, this.key && this.binding);
    const epoch = this.epoch;

    return this.withRawKey((raw) => devices.sealBatch(raw, recipientsForKey, () => this.current(epoch)));
  }

  async installRecovery(
    policy: ProductPolicy,
    { recoveryContext, envelope, recovery, localContext, minimumGeneration }: RecoveryInstall,
  ): Promise<void> {
    const binding = this.context(recoveryContext);
    const local = this.context(localContext);

    assertRecoveryPolicy(policy, binding);
    const wrapped = recoveryEnvelope(envelope, { binding, local, minimumGeneration });

    this.lock(false);
    const epoch = this.epoch;

    this.recoveryOperations.add(recovery);

    try {
      await unwrapRecovery(this.crypto, binding, recovery, wrapped, {
        current: () => this.current(epoch),
        install: (raw) => {
          this.recoveryOperations.delete(recovery);

          return this.initializeKey(local, { supplied: raw, exhausted: true });
        },
      });
    } finally {
      this.recoveryOperations.delete(recovery);
    }
  }

  async forget(context: WrappingContext): Promise<void> {
    const binding = this.context(context);

    this.lock();
    const epoch = this.epoch;

    await this.storage.deleteKey(keyDomainId(this.ownerId, binding.key));

    this.current(epoch);
    this.setState('recovery-required');
  }

  lock(broadcast = true): void {
    this.epoch++;
    this.key = undefined;
    this.writer.pause();
    this.binding = undefined;
    this.primaryEnvelope = undefined;
    this.localEnrollment.cancel();
    this.unlocker.cancel();
    for (const recovery of this.recoveryOperations) {
      recovery.cancel();
    }
    this.recoveryOperations.clear();
    this.setState(this.closed ? 'unavailable' : 'locked');

    if (broadcast) {
      try {
        this.channel?.postMessage('lock');
      } catch {
        this.setState('unavailable');
      }
    }
  }

  close(broadcast = true): void {
    this.lock(broadcast);
    this.closed = true;
    this.channel?.removeEventListener('message', this.message);
    this.channel?.close();
    this.storage.close();
    this.setState('unavailable');
  }

  private async unlockKey(
    context: WrappingContext,
    load: (id: string) => Promise<WrappedKey | undefined>,
    unlock = this.unlocker,
    primary = true,
    retainUnlock = false,
  ): Promise<void> {
    this.lock(false);
    const epoch = this.epoch;
    const binding = this.context(context);

    try {
      const wrapped = await load(keyDomainId(this.ownerId, binding.key));

      this.current(epoch);

      if (!wrapped) {
        throw new VaultError('recovery-required');
      }

      const key = await withUnwrappedKey(unlock, this.crypto, binding, {
        envelope: wrapped,
        pinAttempt: binding.method === 'pin-argon2id',
        current: () => this.current(epoch),
        work: (raw) => this.crypto.importDataKey(raw),
      });

      this.current(epoch);

      if (retainUnlock) {
        this.unlocker = unlock;
      }

      this.selectKey(binding, key, primary ? wrapped : undefined);
    } catch (error) {
      throw this.failure(error, epoch);
    }
  }

  private async sealUnit(
    context: DataContext,
    plaintext: Uint8Array,
    persist: boolean,
    usage?: EncryptionUsage,
  ): Promise<DataEnvelope> {
    const epoch = this.epoch;
    const parsed = dataContextSchema.safeParse(context);

    if (!parsed.success) {
      throw new VaultError('corrupt');
    }

    const operation = parsed.data;

    if (isAssistantJobKeyRecord(operation)) {
      throw new VaultError('unsupported-version');
    }

    const key = this.dataKey(operation);

    try {
      const envelope = await sealVaultUnit({
        storage: this.storage,
        crypto: this.crypto,
        ownerId: this.ownerId,
        context: operation,
        key,
        plaintext,
        persist,
        current: () => this.current(epoch),
        writer: this.writer,
        usage,
      });

      return envelope;
    } catch (error) {
      throw this.failure(error, epoch);
    }
  }

  private async persistGeneration(binding: WrappingContext, options: KeySetup) {
    const { supplied, exhausted, prepared, unlock = this.unlocker } = options;
    const epoch = this.epoch;
    const { key, wrapped } = await storeGenerationKey(this.storage, unlock, this.crypto, {
      binding,
      current: () => this.current(epoch),
      supplied,
      exhausted,
      prepared,
    });

    this.current(epoch);
    this.selectKey(binding, key, wrapped);
  }

  private selectKey(binding: WrappingContext, key: CryptoKey, wrapped?: WrappedKey) {
    this.key = key;
    this.binding = binding;
    this.primaryEnvelope = wrapped;
    this.setState('ready');
  }

  private async initializeKey(context: WrappingContext, options: KeySetup = {}): Promise<void> {
    this.lock(false);
    const epoch = this.epoch;
    const binding = this.context(context);

    try {
      await this.persistGeneration(binding, options);
    } catch (error) {
      throw this.failure(error, epoch);
    }
  }

  private retainedBinding(key: KeyDomain) {
    if (!this.binding || !this.key) {
      throw new VaultError('locked');
    }

    this.requirePrimary();

    return historicalBinding(this.binding, key);
  }

  private async withRawKey<T>(
    work: (raw: Uint8Array) => Promise<T>,
    binding = this.binding,
    unlock = this.unlocker,
  ): Promise<T> {
    if (!binding || !this.key) {
      throw new VaultError('locked');
    }

    this.requirePrimary();
    const epoch = this.epoch;

    try {
      const result = await withStoredKey(this.storage, unlock, this.crypto, {
        binding,
        current: () => this.current(epoch),
        work,
      });

      return result;
    } catch (error) {
      throw this.failure(error, epoch);
    }
  }

  private requirePrimary(): void {
    if (!this.primaryEnvelope) {
      throw new VaultError('primary-required');
    }
  }

  private readonly message = (event: MessageEvent<unknown>) => {
    if (event.data === 'lock') {
      this.lock(false);
    }
  };

  private context(context: WrappingContext): WrappingContext {
    const result = wrappingContextSchema.safeParse(context);

    if (this.closed || !result.success || result.data.ownerId !== this.ownerId) {
      throw new VaultError('unavailable');
    }

    return result.data;
  }

  private dataKey(context: DataContext): CryptoKey {
    if (this.closed || !this.key || !this.binding) {
      throw new VaultError('locked');
    }

    const result = dataContextSchema.safeParse(context);

    if (!result.success || keyDomainId(this.ownerId, context.key) !== keyDomainId(this.ownerId, this.binding.key)) {
      throw new VaultError('corrupt');
    }

    return this.key;
  }

  private async decryptEnvelope(
    context: DataContext,
    envelope: DataEnvelope,
    mode?: 'candidate',
  ): Promise<Uint8Array<ArrayBuffer>> {
    const epoch = this.epoch;
    const parsed = dataContextSchema.safeParse(context);

    if (!parsed.success) {
      throw new VaultError('corrupt');
    }

    const key = await this.decryptionKey(parsed.data);

    try {
      const plaintext = await openVaultUnit(this.crypto, key, parsed.data, envelope, () => this.current(epoch));

      return plaintext;
    } catch (error) {
      // Reject a bad incoming envelope without invalidating the key for the verified replica.
      if (mode === 'candidate' && error instanceof CryptoContractError && vaultFailureState(error.code) === 'corrupt') {
        this.current(epoch);

        throw new VaultError('corrupt');
      }

      throw this.failure(error, epoch);
    }
  }

  private async decryptionKey(context: DataContext): Promise<CryptoKey> {
    if (this.binding && context.key.generation < this.binding.key.generation) {
      return this.withRawKey((raw) => this.crypto.importDataKey(raw), historicalBinding(this.binding, context.key));
    }

    return this.dataKey(context);
  }

  private current(epoch: number): void {
    if (this.closed || epoch !== this.epoch) {
      throw new VaultError('stale-operation');
    }
  }

  private failure(error: unknown, epoch: number): VaultError {
    if (this.closed || epoch !== this.epoch) {
      return new VaultError('stale-operation');
    }

    const code = error instanceof VaultError || error instanceof CryptoContractError ? error.code : 'unavailable';

    if (code === 'writer-sync-required') {
      return new VaultError(code);
    }

    const state = code === 'pin-retry' ? 'locked' : vaultFailureState(code);

    this.setState(state);

    if (state !== 'quota') {
      this.key = undefined;
      this.binding = undefined;
      this.primaryEnvelope = undefined;
      this.localEnrollment.cancel();
      // Failed authentication invalidates other in-flight reads under this unlocked state as well.
      this.epoch++;
      this.unlocker.cancel();
    }

    return error instanceof VaultError ? error : new VaultError(state);
  }

  private setState(state: VaultState): void {
    this.phase = state;
    this.changed(state);
  }
}
