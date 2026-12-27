/* eslint-disable max-lines -- Open scopes, custody, and cancellation share the same account lifecycle. */
import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, computed, effect, inject, signal } from '@angular/core';
import {
  type BrowserVaultUnlock,
  type BrowserVault,
  type DeviceCustody,
  PinUnlock,
  WebCryptoDevices,
} from '@visomi-stack/web-frontend-db';
import {
  VaultError,
  keyDomainId,
  wrappingAad,
  type DataContext,
  type DataEnvelope,
  type DeliveryBinding,
  type VaultState,
  type VaultPasskeyUse,
  type WrappingContext,
  type KeyDomain,
} from '@visomi-stack/shared-db';
import { Session, localVaultOwner } from '@nive/web-angular/auth/session/session';

import { clearCombinedPrf, clearCombinedPrfForOtherOwner } from '../passkey/combined-prf';
import { ClientDatabase } from '../db/database';

import { custodyId, latestBindings } from './vault-bindings';
import {
  devicePrfUnlock,
  openBrowserScope,
  openDeviceCustody,
  requireVaultView,
  type BrowserVaultScope,
} from './local-unlock';
import { AlternateEnrollment, alternateGenerationIsCurrent, openAlternateDevice } from './local-alternate';
import { assertVaultCurrent, openVaultStorage, readVaultBinding, type ReadVaultBinding } from './vault-session-io';
import { broadcastVaultLock, watchVaultActivity } from './vault-auto-lock';
import { consumeVaultBytes, decodeVaultText, encryptVaultText } from './vault-text';

/** Browser-only key custody bound to the current cloud account, never an automatic login side effect. */
@Service()
export class VaultSession {
  private readonly session = inject(Session);
  private readonly database = inject(ClientDatabase);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);

  private readonly revision = signal(0);
  private readonly explicitLocks = signal(0);
  private readonly selected = signal<{ id: string; version: number; ownerId: string } | null>(null);
  private readonly phase = signal<VaultState>('locked');
  private readonly cleartext = signal('');
  private readonly catalog = signal<WrappingContext[]>([]);

  private readonly scopes = new Map<string, BrowserVaultScope>();
  private readonly devices = new Map<string, DeviceCustody>();
  private readonly openCustody = computed(() => {
    this.revision();

    return (
      [...this.scopes.values()].some(({ vault }) => vault.state === 'ready') ||
      [...this.devices.values()].some((device) => device.ready)
    );
  });

  private readonly alternateScopes = new Map<string, 'opening' | 'ready'>();
  private readonly bindings = new Map<string, WrappingContext>();
  private readonly cleanup = this.destroyRef.onDestroy(() => this.dispose());
  private readonly enrollment = new AlternateEnrollment();

  private observedVersion = this.session.operationVersion();
  private epoch = 0;
  private activity: ReturnType<typeof watchVaultActivity> | undefined;
  private locked = new AbortController();
  private removeCancellation: (() => void) | undefined;

  readonly state = computed<VaultState>(() => {
    const selection = this.selected();

    this.revision();

    return selection &&
      selection.ownerId === localVaultOwner(this.session) &&
      selection.version === this.session.operationVersion() &&
      !this.activity?.expired()
      ? this.phase()
      : 'locked';
  });
  readonly ready = computed(() => this.state() === 'ready');
  readonly plaintext = computed(() => (this.ready() ? this.cleartext() : ''));
  readonly knownBindings = computed(() =>
    this.observedVersion === this.session.operationVersion()
      ? this.catalog().filter((binding) => binding.ownerId === localVaultOwner(this.session))
      : [],
  );

  readonly explicitLockVersion = this.explicitLocks.asReadonly();

  readonly writer = () => this.active().vault.writer;

  isSelected(context: WrappingContext): boolean {
    return this.selected()?.id === keyDomainId(context.ownerId, context.key);
  }

  clearDisplay(): void {
    this.cleartext.set('');
  }

  isOpen(context: WrappingContext): boolean {
    this.revision();
    const id = keyDomainId(context.ownerId, context.key);

    return (
      context.ownerId === localVaultOwner(this.session) &&
      !this.session.cancellation().aborted &&
      this.observedVersion === this.session.operationVersion() &&
      Boolean(this.bindings.get(id) && wrappingAad(this.bindings.get(id)!) === wrappingAad(context)) &&
      this.scopes.get(id)?.vault.state === 'ready' &&
      !this.activity?.expired()
    );
  }

  canResume(context: WrappingContext): boolean {
    return (
      this.isOpen(context) &&
      this.alternateScopes.get(keyDomainId(context.ownerId, context.key)) !== 'opening' &&
      this.devices.get(custodyId(context))?.ready === true
    );
  }

  openedWithPrimary(context: WrappingContext): boolean {
    return this.isOpen(context) && !this.alternateScopes.has(keyDomainId(context.ownerId, context.key));
  }

  requirePrimary(context: WrappingContext): void {
    const usable = this.canResume(context);

    if (!usable || !this.openedWithPrimary(context)) {
      throw new VaultError(usable ? 'primary-required' : 'locked');
    }
  }

  completeAlternate(binding: WrappingContext): void {
    const id = keyDomainId(binding.ownerId, binding.key);

    if (
      this.alternateScopes.get(id) !== 'opening' ||
      !this.devices.get(custodyId(binding))?.ready ||
      !this.resume(binding)
    ) {
      throw new VaultError('stale-operation');
    }

    this.alternateScopes.set(id, 'ready');
    this.revision.update((value) => value + 1);
  }

  cancellation(): AbortSignal {
    return this.locked.signal;
  }

  resume(context: WrappingContext): boolean {
    if (!this.isOpen(context)) {
      return false;
    }

    this.selected.set({
      id: keyDomainId(context.ownerId, context.key),
      version: this.session.operationVersion(),
      ownerId: context.ownerId,
    });

    this.phase.set('ready');
    this.clearDisplay();

    return true;
  }

  /** Cancel obsolete view work synchronously, keeping only fully unlocked custody in this account session. */
  release(): void {
    this.invalidate();
    this.selected.set(null);
    this.clearDisplay();
    this.phase.set('locked');
    for (const [id, { vault }] of this.scopes) {
      if (vault.state !== 'ready' || this.alternateScopes.get(id) === 'opening') {
        vault.lock(false);
      }
    }
    for (const device of this.devices.values()) {
      if (!device.ready) {
        device.lock();
      }
    }
  }

  deviceUnlock(binding: WrappingContext, rpId: string, abortSignal: AbortSignal, credentials?: CredentialsContainer) {
    const session = this.identity(binding.ownerId);
    const cancellation = AbortSignal.any([session.signal, abortSignal, this.locked.signal]);

    return devicePrfUnlock(this.document.defaultView, binding, rpId, cancellation, credentials);
  }

  connect(
    context: WrappingContext,
    rpId: string,
    initialize = false,
    { pin, unlock, initialKey }: { pin?: Uint8Array; unlock?: BrowserVaultUnlock; initialKey?: Uint8Array } = {},
  ): Promise<void> {
    if (initialize && initialKey) {
      return this.install(context, rpId, initialKey, pin, unlock);
    }

    return this.openBinding(context, rpId, { initialize, pin }, (vault) =>
      initialize ? vault.initialize(context, unlock) : vault.unlock(context, unlock),
    );
  }

  openAlternate(
    primary: WrappingContext,
    binding: WrappingContext,
    rpId: string,
    abortSignal: AbortSignal,
    options: { pin?: Uint8Array; credentials?: CredentialsContainer; evaluated?: BrowserVaultUnlock } = {},
  ): Promise<DeviceCustody> {
    return openAlternateDevice(this, {
      primary,
      binding,
      rpId,
      ...options,
      signal: AbortSignal.any([abortSignal, this.locked.signal, this.session.cancellation()]),
    });
  }

  connectAlternate(primary: WrappingContext, binding: WrappingContext, rpId: string, unlock: BrowserVaultUnlock) {
    this.devices.get(custodyId(primary))?.lock();

    return this.openBinding(primary, rpId, { alternate: binding }, (vault) =>
      vault.unlockLocalAlternate(primary, binding, unlock),
    );
  }

  async enrollAlternate(
    primary: WrappingContext,
    rpId: string,
    use: VaultPasskeyUse,
    abortSignal: AbortSignal,
    pin?: Uint8Array,
  ) {
    this.requirePrimary(primary);
    const session = this.identity(primary.ownerId);
    const vault = this.scopes.get(keyDomainId(primary.ownerId, primary.key))!.vault;

    await this.enrollment.run(vault, this.database, primary, {
      view: this.document.defaultView,
      rpId,
      pin,
      use,
      signal: AbortSignal.any([session.signal, this.locked.signal, abortSignal]),
      current: () => session.isCurrent() && this.openedWithPrimary(primary),
    });
  }

  localAlternate(binding: WrappingContext): Promise<WrappingContext | undefined> {
    return this.readLocalBinding(async (storage) => {
      const current = await alternateGenerationIsCurrent(this.database, binding, this.session.cancellation());
      const pair = await (current ? storage.localPasskeys?.getPair(binding) : undefined);

      return pair?.resource.alternate;
    });
  }

  deliver(context: WrappingContext, recipient: DeliveryBinding, pin?: Uint8Array) {
    this.requirePrimary(context);

    return this.withSelected(context, (vault) =>
      vault.deliver(
        recipient,
        new WebCryptoDevices(this.document.defaultView!.crypto),
        pin ? new PinUnlock(async () => Uint8Array.from(pin)) : undefined,
      ),
    );
  }

  async withSelected<T>(context: WrappingContext, work: (vault: BrowserVault) => Promise<T>): Promise<T> {
    const { vault, isCurrent } = this.selectedScope(context);
    const result = await work(vault);

    assertVaultCurrent(isCurrent);

    return result;
  }

  pinReplacementStorage(
    context: WrappingContext,
  ): Pick<BrowserVaultScope['storage'], 'pinReplacement' | 'advancePinRetirements'> {
    return this.selectedScope(context).storage;
  }

  async advanceGeneration(before: WrappingContext, after: WrappingContext, raw: Uint8Array, explicit = false) {
    const { vault, storage, session, isCurrent } = this.selectedScope(before);

    this.requirePrimary(before);
    const previous = keyDomainId(before.ownerId, before.key);
    const next = keyDomainId(after.ownerId, after.key);

    await vault.advanceGeneration(after, raw, explicit);

    if (!isCurrent() || !this.isSelected(before)) {
      throw new VaultError('stale-operation');
    }

    this.scopes.delete(previous);
    this.bindings.delete(previous);
    this.alternateScopes.delete(previous);
    this.scopes.get(next)?.vault.close(false);
    this.scopes.set(next, { vault, storage });
    this.bindings.set(next, after);
    this.alternateScopes.delete(next);
    this.selected.set({ id: next, version: session.version, ownerId: session.ownerId });
    this.catalog.update((current) => latestBindings(current, [after]));
    this.clearDisplay();
    this.revision.update((value) => value + 1);
  }

  /** Caller has verified the signed delivery with the independently trusted signer. */
  install(
    context: WrappingContext,
    rpId: string,
    raw: Uint8Array,
    pin?: Uint8Array,
    unlock?: Parameters<BrowserVault['install']>[2],
  ): Promise<void> {
    return this.openBinding(context, rpId, { initialize: true, pin }, (vault) => vault.install(context, raw, unlock));
  }

  seal(context: DataContext, value: string): Promise<DataEnvelope> {
    return this.encryptText(context, value, true);
  }

  async read(context: DataContext): Promise<void> {
    const { vault, isCurrent } = this.active();

    await consumeVaultBytes(vault.open(context), isCurrent, (bytes) => this.cleartext.set(decodeVaultText(bytes)));
  }

  prepare(context: DataContext, value: string): Promise<DataEnvelope> {
    return this.encryptText(context, value, false);
  }

  async readEnvelope(envelope: DataEnvelope, display = true, mode?: 'candidate'): Promise<void> {
    const { vault, isCurrent } = this.active();

    await consumeVaultBytes(vault.decrypt(envelope.context, envelope, mode), isCurrent, (clear) => {
      if (display) {
        this.cleartext.set(decodeVaultText(clear));
      }
    });
  }

  async readTextEnvelope(envelope: DataEnvelope, mode?: 'candidate'): Promise<string> {
    const { vault, isCurrent } = this.active();

    return consumeVaultBytes(vault.decrypt(envelope.context, envelope, mode), isCurrent, decodeVaultText);
  }

  localBinding(key: KeyDomain, localPasskey = false): Promise<WrappingContext | undefined> {
    return this.readLocalBinding((storage, ownerId) =>
      localPasskey ? storage.localPasskeys?.get(keyDomainId(ownerId, key)) : storage.getCurrentKey(ownerId, key),
    );
  }

  localLatestBinding(key: Omit<KeyDomain, 'generation'>): Promise<WrappingContext | undefined> {
    return this.readLocalBinding((storage, ownerId) => storage.getLatestKey(ownerId, key));
  }

  async device(
    binding: WrappingContext,
    rpId: string,
    provision: boolean | 'resume' = false,
    pin?: Uint8Array,
    unlock?: BrowserVaultUnlock | { primary: WrappingContext; binding: WrappingContext; unlock: BrowserVaultUnlock },
  ): Promise<DeviceCustody> {
    const session = this.identity(binding.ownerId);
    const view = requireVaultView(this.document.defaultView, binding.origin);

    this.bindCancellation(session.signal);

    const device = await openDeviceCustody({
      devices: this.devices,
      id: custodyId(binding),
      binding,
      view,
      rpId,
      provision,
      pin,
      unlock,
      openStorage: () => openVaultStorage(this.database, session),
    });

    assertVaultCurrent(session.isCurrent);

    this.revision.update((value) => value + 1);

    return device;
  }

  /** Failed local unlock affects only this binding; explicit lock/logout still closes every scope. */
  lockContext(context: WrappingContext): void {
    const id = keyDomainId(context.ownerId, context.key);
    const binding = this.bindings.get(id);

    if (binding && wrappingAad(binding) !== wrappingAad(context)) {
      return;
    }

    this.invalidate();
    this.clearDisplay();

    if (this.selected()?.id === id) {
      this.selected.set(null);
      this.phase.set('locked');
    }

    this.scopes.get(id)?.vault.lock(false);
    this.devices.get(custodyId(context))?.lock();
    this.revision.update((value) => value + 1);
  }

  lockExplicitly(): void {
    this.explicitLocks.update((value) => value + 1);
    this.lock();
  }

  lock(broadcast = true): void {
    clearCombinedPrf(this.document.defaultView);

    const owner = localVaultOwner(this.session);

    if (broadcast && !this.scopes.size && owner) {
      broadcastVaultLock(owner);
    }

    this.lockScopes(broadcast);
  }

  private lockScopes(broadcast: boolean): void {
    this.activity?.stop();
    this.activity = undefined;
    this.invalidate();
    this.cleartext.set('');
    this.phase.set('locked');
    for (const { vault } of this.scopes.values()) {
      vault.lock(broadcast);
    }
    for (const device of this.devices.values()) {
      device.lock();
    }
  }

  private async encryptText(context: DataContext, value: string, store: boolean): Promise<DataEnvelope> {
    const { vault, isCurrent } = this.active();

    return encryptVaultText(vault, context, value, store, isCurrent);
  }

  private async readLocalBinding(read: ReadVaultBinding): Promise<WrappingContext | undefined> {
    const ownerId = localVaultOwner(this.session);

    if (!ownerId) {
      throw new VaultError('locked');
    }

    const session = this.identity(ownerId);

    return readVaultBinding({
      database: this.database,
      read,
      session,
      document: this.document,
    });
  }

  private async openBinding(
    context: WrappingContext,
    rpId: string,
    { initialize, pin, alternate }: { initialize?: boolean; pin?: Uint8Array; alternate?: WrappingContext },
    open: (vault: BrowserVault) => Promise<void>,
  ): Promise<void> {
    const session = this.identity(context.ownerId);
    const view = requireVaultView(this.document.defaultView, context.origin);

    if (!['passkey-prf', 'pin-argon2id'].includes(context.method)) {
      throw new VaultError('unavailable');
    }

    if (!initialize && !alternate && this.openedWithPrimary(context) && this.resume(context)) {
      return;
    }

    this.bindCancellation(session.signal);
    const id = keyDomainId(context.ownerId, context.key);
    const { vault } = await openBrowserScope({
      scopes: this.scopes,
      id,
      context,
      view,
      rpId,
      pin,
      alternate,
      changedMethod:
        this.alternateScopes.has(id) !== Boolean(alternate) || this.bindings.get(id)?.method !== context.method,
      openStorage: () => openVaultStorage(this.database, session),
      onState: (created, state) => this.updateScopeState(created, state),
      onLock: () => {
        this.explicitLocks.update((value) => value + 1);
        this.lock(false);
      },
    });

    assertVaultCurrent(session.isCurrent);

    this.bindings.set(id, context);

    if (alternate) {
      this.alternateScopes.set(id, 'opening');
    } else {
      this.alternateScopes.delete(id);
    }

    this.selected.set({ id, version: session.version, ownerId: context.ownerId });
    this.cleartext.set('');

    await open(vault);

    // Lock/dispose already invalidated the SDK operation. A cached scope may now have a newer unlock.
    assertVaultCurrent(session.isCurrent);

    this.catalog.update((current) => latestBindings(current, [context]));
  }

  private updateScopeState(vault: BrowserVault, state: VaultState): void {
    if ([...this.scopes.values()].every((scope) => !(scope.vault === vault))) {
      return;
    }

    this.cleartext.set('');
    const id = this.selected()?.id ?? '';
    const isPrimary = !this.alternateScopes.has(id);

    if (this.scopes.get(id)?.vault === vault && (state !== 'ready' || isPrimary)) {
      this.phase.set(state);
    }

    this.revision.update((value) => value + 1);
  }

  private identity(ownerId: string) {
    if (this.activity?.expired()) {
      this.lock(false);
    }

    if (localVaultOwner(this.session) !== ownerId || this.session.cancellation().aborted) {
      this.lock();

      throw new VaultError('locked');
    }

    const epoch = this.epoch;
    const session = { ownerId, version: this.session.operationVersion(), signal: this.session.cancellation() };

    return { ...session, isCurrent: () => this.current(epoch, session) };
  }

  private selectedScope(context: WrappingContext) {
    if (!this.isSelected(context) || !this.canResume(context)) {
      throw new VaultError('locked');
    }

    return this.active();
  }

  private active() {
    const selected = this.selected();

    if (!selected || this.activity?.expired() || this.state() !== 'ready') {
      throw new VaultError('locked');
    }

    const session = this.identity(selected.ownerId);
    const scope = this.scopes.get(selected.id);

    if (!scope || session.version !== selected.version) {
      this.lock();

      throw new VaultError('locked');
    }

    return { ...scope, session, isCurrent: session.isCurrent };
  }

  private invalidate(): void {
    this.locked.abort();
    this.locked = new AbortController();
    this.epoch++;
  }

  private current(epoch: number, session: { ownerId: string; version: number; signal: AbortSignal }): boolean {
    return (
      epoch === this.epoch &&
      !this.activity?.expired() &&
      !session.signal.aborted &&
      session.ownerId === localVaultOwner(this.session) &&
      session.version === this.session.operationVersion()
    );
  }

  private bindCancellation(abortSignal: AbortSignal): void {
    this.removeCancellation?.();
    const cancel = () => this.dispose();

    abortSignal.addEventListener('abort', cancel, { once: true });
    this.removeCancellation = () => abortSignal.removeEventListener('abort', cancel);
  }

  private dispose(): void {
    this.lockScopes(false);
    for (const { vault } of this.scopes.values()) {
      vault.close(false);
    }
    this.scopes.clear();
    this.bindings.clear();
    this.alternateScopes.clear();
    this.catalog.set([]);
    for (const device of this.devices.values()) {
      device.close();
    }
    this.devices.clear();
    this.removeCancellation?.();
    this.removeCancellation = undefined;
    this.selected.set(null);
  }

  private readonly idleLock = effect((cleanup) => {
    if (!this.openCustody()) {
      return;
    }

    const activity = watchVaultActivity(this.document, () => this.lock(false));

    this.activity = activity;
    cleanup(() => {
      activity.stop();
      this.activity = undefined;
    });
  });

  private readonly sessionChanged = effect(() => {
    const version = this.session.operationVersion();
    const owner = localVaultOwner(this.session);

    clearCombinedPrfForOtherOwner(this.document.defaultView, owner);

    if (version === this.observedVersion && owner) {
      return;
    }

    this.observedVersion = version;
    this.dispose();
  });
}
