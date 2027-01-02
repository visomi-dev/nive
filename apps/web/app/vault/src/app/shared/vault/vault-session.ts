/* eslint-disable max-lines -- Open scopes, custody, and cancellation share the same account lifecycle. */
import { DOCUMENT } from '@angular/common';
import {
  DestroyRef,
  InjectionToken,
  Service,
  afterRenderEffect,
  computed,
  effect,
  inject,
  signal,
  type WritableSignal,
} from '@angular/core';
import { NavigationEnd, NavigationStart, PRIMARY_OUTLET, Router, type UrlTree } from '@angular/router';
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
  vaultLocalKey,
  type DataContext,
  type DataEnvelope,
  type DeliveryBinding,
  type VaultState,
  type VaultPasskeyUse,
  type WrappingContext,
  type KeyDomain,
} from '@visomi-stack/shared-db';
import { Session, localVaultOwner } from '@nive/web-angular/auth/session/session';
import { DocumentWork } from '@nive/web-angular/shared/document-work';

import {
  clearCombinedPrf,
  clearCombinedPrfForBinding,
  clearCombinedPrfForOtherOwner,
  extendCombinedPrf,
  recheckCombinedPrf,
  restoreCombinedPrfExpiry,
} from '../passkey/combined-prf';
import { ClientDatabase } from '../db/database';
import { householdMatcher } from '../../household/household-route';

import { custodyId, latestBindings } from './vault-bindings';
import {
  devicePrfUnlock,
  openBrowserScope,
  openDeviceCustody,
  openLocalVault,
  requireVaultView,
  type BrowserVaultScope,
} from './local-unlock';
import { AlternateEnrollment, alternateGenerationIsCurrent, openAlternateDevice } from './local-alternate';
import { requestPersistentStorage } from './request-persistent-storage';
import { assertVaultCurrent, openVaultStorage, readVaultBinding, type ReadVaultBinding } from './vault-session-io';
import { broadcastVaultLock, watchVaultActivity } from './vault-auto-lock';
import { consumeVaultBytes, decodeVaultText, encryptVaultText } from './vault-text';
import { claimedPinUnlock, deriveWaitingPin } from './waiting-pin';

/** An independent selection over custody owned by the account session. */
export const vaultSelectionOwner = new InjectionToken<VaultSession>('Vault selection owner');

type HouseholdOpening = {
  primary: WrappingContext;
  method: WrappingContext;
  source?: WrappingContext;
  selection: VaultSession;
  done: Promise<boolean>;
  cancel: () => void;
};

function staysWithHousehold(url: UrlTree, scope: Extract<KeyDomain['scope'], { kind: 'resource' }>): boolean {
  const segments = url.root.children[PRIMARY_OUTLET]?.segments;

  if (segments?.length === 1 && segments[0].path === 'home') {
    return true;
  }

  if (!segments || !householdMatcher(segments)) {
    return false;
  }

  const params = url.queryParamMap;
  const defaultScope = !params.has('tenantId') && !params.has('scopeId');
  const sameScope = params.get('tenantId') === scope.tenantId && params.get('scopeId') === scope.resourceId;

  return !params.has('objectId') && (defaultScope || sameScope);
}

/** Browser-only key custody bound to the current cloud account, never an automatic login side effect. */
@Service()
export class VaultSession {
  private readonly session = inject(Session);
  private readonly router = inject(Router, { optional: true });
  private readonly database = inject(ClientDatabase);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly documentWork = inject(DocumentWork);
  private readonly owner: VaultSession = inject(vaultSelectionOwner, { optional: true }) ?? this;

  private readonly selected = signal<{ id: string; version: number; ownerId: string } | null>(null);
  private readonly phase = signal<VaultState>('locked');
  private readonly cleartext = signal('');
  private readonly waitingPin = signal<{ source: WrappingContext; binding: WrappingContext; key: CryptoKey } | null>(
    null,
  );

  private readonly revision: WritableSignal<number> = this.owner === this ? signal(0) : this.owner.revision;
  private readonly scopes: Map<string, BrowserVaultScope> = this.owner === this ? new Map() : this.owner.scopes;
  private readonly openVault = computed(() => {
    this.revision();

    return [...this.scopes.values()].some(({ vault }) => vault.state === 'ready');
  });

  private readonly devices: Map<string, DeviceCustody> = this.owner === this ? new Map() : this.owner.devices;
  private readonly openCustody = computed(() => {
    this.revision();

    return this.openVault() || [...this.devices.values()].some((device) => device.ready);
  });

  private readonly explicitLocks: WritableSignal<number> = this.owner === this ? signal(0) : this.owner.explicitLocks;
  private readonly catalog: WritableSignal<WrappingContext[]> =
    this.owner === this ? signal<WrappingContext[]>([]) : this.owner.catalog;
  private readonly alternateScopes: Map<string, 'opening' | 'ready'> =
    this.owner === this ? new Map() : this.owner.alternateScopes;
  private readonly bindings: Map<string, WrappingContext> = this.owner === this ? new Map() : this.owner.bindings;
  private readonly generationWrites: Map<string, Promise<boolean>> =
    this.owner === this ? new Map() : this.owner.generationWrites;
  private readonly cleanup = this.destroyRef.onDestroy(() => (this.owner === this ? this.dispose() : this.release()));
  private readonly enrollment = new AlternateEnrollment();
  private readonly protectOpenVaults = this.documentWork.protect(this.openVault, this.destroyRef, 'vault');

  private observedVersion = this.session.operationVersion();
  private epoch = 0;
  private activity: ReturnType<typeof watchVaultActivity> | undefined;
  private locked = new AbortController();
  private closed = new AbortController();
  private pinPreparation: { source: WrappingContext; cancel: () => void } | undefined;
  private removeCancellation: (() => void) | undefined;
  private householdOpening: HouseholdOpening | undefined;

  readonly state = computed<VaultState>(() => {
    const selection = this.selected();

    this.revision();

    if (
      !selection ||
      selection.ownerId !== localVaultOwner(this.session) ||
      selection.version !== this.session.operationVersion() ||
      this.owner.activity?.expired()
    ) {
      return 'locked';
    }

    if (this.owner === this) {
      return this.phase();
    }

    const state = this.scopes.get(selection.id)?.vault.state;

    return state === 'ready' && this.alternateScopes.get(selection.id) === 'opening' ? 'locked' : (state ?? 'locked');
  });
  readonly ready = computed(() => this.state() === 'ready');
  readonly plaintext = computed(() => (this.ready() ? this.cleartext() : ''));
  readonly knownBindings = computed(() =>
    this.owner.observedVersion === this.session.operationVersion()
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
      this.owner.observedVersion === this.session.operationVersion() &&
      Boolean(this.bindings.get(id) && wrappingAad(this.bindings.get(id)!) === wrappingAad(context)) &&
      this.scopes.get(id)?.vault.state === 'ready' &&
      !this.owner.activity?.expired()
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
    return this.owner === this ? this.locked.signal : AbortSignal.any([this.locked.signal, this.owner.closed.signal]);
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
    const opening = this.owner.householdOpening;

    if (opening?.selection === this) {
      return;
    }

    const selected = this.selected();

    this.invalidate();
    this.selected.set(null);
    this.clearDisplay();
    this.phase.set('locked');

    if (this.owner !== this) {
      if (selected) {
        const scope = this.scopes.get(selected.id);

        if (scope && (scope.vault.state !== 'ready' || this.alternateScopes.get(selected.id) === 'opening')) {
          scope.vault.lock(false);
        }
      }

      return;
    }

    this.releaseUnselectedScopes(opening);
  }

  deviceUnlock(binding: WrappingContext, rpId: string, abortSignal: AbortSignal, credentials?: CredentialsContainer) {
    const session = this.identity(binding.ownerId);
    const cancellation = AbortSignal.any([session.signal, abortSignal, this.locked.signal]);

    return devicePrfUnlock(this.document.defaultView, binding, rpId, cancellation, credentials);
  }

  localUnlockLifetime(ownerId: string): AbortSignal {
    const session = this.identity(ownerId);

    return AbortSignal.any([session.signal, this.owner.closed.signal]);
  }

  /** Open local custody on Home's selection. A route can leave while the account owns the attempt. */
  openHousehold(primary: WrappingContext, method: WrappingContext, rpId: string): Promise<boolean> {
    const { scope } = primary.key;
    const owner = this.owner;

    if (scope.kind !== 'resource' || this === owner || !this.session.full()) {
      return Promise.resolve(false);
    }

    const existing = owner.householdOpening;

    if (
      existing &&
      wrappingAad(existing.primary) === wrappingAad(primary) &&
      wrappingAad(existing.method) === wrappingAad(method)
    ) {
      return existing.done;
    }

    existing?.cancel();

    const ownerId = primary.ownerId;
    const session = this.identity(ownerId);
    const lifetime = AbortSignal.any([session.signal, owner.closed.signal]);
    const controller = new AbortController();
    const operationSignal = controller.signal;
    const waitingPin = method.method === 'pin-argon2id';
    let settle!: (opened: boolean) => void;
    const done = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const finish = (opened: boolean) => {
      if (owner.householdOpening !== opening) {
        return;
      }

      owner.householdOpening = undefined;
      lifetime.removeEventListener('abort', cancel);
      navigation?.unsubscribe();

      if (!opened) {
        controller.abort();
        this.lockContext(primary);
      }

      this.release();
      settle(opened);
    };
    const cancel = () => finish(false);
    const opening = {
      primary,
      method,
      source: waitingPin ? owner.waitingPin()?.source : undefined,
      selection: this,
      done,
      cancel,
    };
    const router = this.router;
    const navigation = router?.events.subscribe((event) => {
      if (!(event instanceof NavigationStart || event instanceof NavigationEnd)) {
        return;
      }

      const url = event instanceof NavigationStart ? event.url : event.urlAfterRedirects;
      const tree = router.parseUrl(url);

      if (!staysWithHousehold(tree, scope)) {
        cancel();
      }
    });

    owner.householdOpening = opening;
    lifetime.addEventListener('abort', cancel, { once: true });

    const current = () => {
      operationSignal.throwIfAborted();
      assertVaultCurrent(session.isCurrent);
    };

    void openLocalVault({
      vault: this,
      database: this.database,
      key: vaultLocalKey({ tenantId: scope.tenantId, scopeId: scope.resourceId, product: primary.key.product }),
      rpId,
      ownerId,
      view: this.document.defaultView,
      method: method.method,
      heldPasskeyOnly: !waitingPin,
      waitingPin,
      signal: operationSignal,
      current,
      opening,
    })
      .then(({ storage }) => storage.close())
      .then(() => finish(true), cancel);

    return done;
  }

  pendingHousehold(target: { tenantId: string; scopeId: string } | null): Promise<boolean> | undefined {
    const opening = this.owner.householdOpening;
    const scope = opening?.primary.key.scope;

    if (!opening || scope?.kind !== 'resource') {
      return;
    }

    if (scope.tenantId !== target?.tenantId || scope.resourceId !== target.scopeId) {
      opening.cancel();

      return;
    }

    return opening.done;
  }

  followWaitingPrf(source: WrappingContext): void {
    extendCombinedPrf(this.document.defaultView, source.ownerId, () => this.canResume(source));
  }

  async localPasskeyPeers(binding: WrappingContext): Promise<WrappingContext[]> {
    const candidates = await this.localPeerBindings(binding);
    const peers: WrappingContext[] = [];

    for (const candidate of candidates) {
      if (this.canResume(candidate)) {
        continue;
      }

      const passkey = await (candidate.method === 'pin-argon2id' ? this.localAlternate(candidate) : candidate);

      if (passkey?.use && passkey.use !== binding.use && passkey.methodId === binding.methodId) {
        peers.push(passkey);
      }
    }

    return peers;
  }

  async localPeerBindings(binding: WrappingContext, lifetime?: AbortSignal): Promise<WrappingContext[]> {
    const session = this.identity(binding.ownerId, lifetime);
    const storage = await openVaultStorage(this.database, session);

    try {
      const bindings = await storage.latestBindings(binding.ownerId);

      assertVaultCurrent(session.isCurrent);

      return bindings.filter(
        (candidate) =>
          candidate.ownerId === binding.ownerId &&
          candidate.origin === binding.origin &&
          candidate.key.product === binding.key.product &&
          candidate.key.domain === binding.key.domain &&
          !this.sameResource(candidate, binding),
      );
    } finally {
      storage.close();
    }
  }

  hasWaitingPin(binding: WrappingContext | undefined): boolean {
    const waiting = this.owner.waitingPin();

    return Boolean(
      binding && waiting && this.canResume(waiting.source) && wrappingAad(waiting.binding) === wrappingAad(binding),
    );
  }

  takeWaitingPin(binding: WrappingContext): BrowserVaultUnlock | undefined {
    if (this.owner !== this) {
      return this.owner.takeWaitingPin(binding);
    }

    const waiting = this.waitingPin();

    if (!waiting || !this.sameResource(waiting.binding, binding)) {
      return undefined;
    }

    const matches = this.hasWaitingPin(binding);

    this.waitingPin.set(null);

    return matches ? claimedPinUnlock(binding, waiting.key, this.localUnlockLifetime(binding.ownerId)) : undefined;
  }

  recheckWaiting(primary: WrappingContext, alternate?: WrappingContext): void {
    if (this.owner !== this) {
      this.owner.recheckWaiting(primary, alternate);

      return;
    }

    recheckCombinedPrf(this.document.defaultView, primary, alternate);
    const opening = this.householdOpening;

    if (
      opening &&
      this.sameResource(opening.primary, primary) &&
      (wrappingAad(opening.primary) !== wrappingAad(primary) ||
        [primary, alternate].every((binding) => !(binding && wrappingAad(binding) === wrappingAad(opening.method))))
    ) {
      opening.cancel();
    }

    const waiting = this.waitingPin();

    if (
      waiting &&
      this.sameResource(waiting.binding, primary) &&
      [primary, alternate].every((current) => !(current && wrappingAad(current) === wrappingAad(waiting.binding)))
    ) {
      this.waitingPin.set(null);
    }
  }

  prepareWaitingPin(
    source: WrappingContext,
    original: Uint8Array,
    peerKey: (abort: AbortSignal) => Promise<Omit<KeyDomain, 'generation'> | undefined>,
  ): (() => Promise<void>) | undefined {
    if (!this.canResume(source)) {
      return;
    }

    const lifetime = this.localUnlockLifetime(source.ownerId);

    if (!this.canResume(source)) {
      return;
    }

    this.pinPreparation?.cancel();
    const controller = new AbortController();
    const abort = AbortSignal.any([controller.signal, lifetime]);
    const pin = Uint8Array.from(original);
    const preparation = { source, cancel: () => controller.abort() };
    let started = false;
    const clear = () => {
      pin.fill(0);
      abort.removeEventListener('abort', clear);

      if (this.pinPreparation === preparation) {
        this.pinPreparation = undefined;
      }
    };

    this.pinPreparation = preparation;
    abort.addEventListener('abort', clear, { once: true });

    return async () => {
      if (started || abort.aborted) {
        return;
      }

      started = true;

      try {
        const candidates = await this.localPeerBindings(source, abort);

        if (candidates.length) {
          const target = await peerKey(abort);

          if (target) {
            await this.derivePeerPin(source, target, pin, abort);
          }
        }
      } catch {
        // The destination keeps its existing unlock methods if preparation cannot finish.
      } finally {
        clear();
      }
    };
  }

  connect(
    context: WrappingContext,
    rpId: string,
    initialize = false,
    {
      pin,
      unlock,
      initialKey,
      retainPin,
    }: {
      pin?: Uint8Array;
      unlock?: BrowserVaultUnlock;
      initialKey?: Uint8Array;
      retainPin?: boolean;
    } = {},
  ): Promise<void> {
    if (initialize && initialKey) {
      return this.install(context, rpId, initialKey, pin, unlock);
    }

    return this.openBinding(context, rpId, { initialize, pin, retainPin }, (vault) => {
      if (retainPin && unlock) {
        return vault.openWithPinKey(context, unlock);
      }

      return initialize ? vault.initialize(context, unlock) : vault.unlock(context, unlock);
    });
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

  localAlternate(binding: WrappingContext, lifetime?: AbortSignal): Promise<WrappingContext | undefined> {
    return this.readLocalBinding(async (storage) => {
      const current = await alternateGenerationIsCurrent(
        this.database,
        binding,
        lifetime ?? this.session.cancellation(),
      );
      const pair = await (current ? storage.localPasskeys?.getPair(binding) : undefined);

      return pair?.resource.alternate;
    }, lifetime);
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
    const account = this.identity(before.ownerId, this.owner.closed.signal);

    this.requirePrimary(before);
    const previous = keyDomainId(before.ownerId, before.key);
    const next = keyDomainId(after.ownerId, after.key);
    const resource = keyDomainId(before.ownerId, { ...before.key, generation: 1 });

    if (this.generationWrites.has(resource)) {
      throw new VaultError('revision-conflict');
    }

    const write = vault.advanceGeneration(after, raw, explicit).then(() => {
      // The committed generation belongs to the account even if the originating view has left.
      if (!account.isCurrent() || this.scopes.get(previous)?.vault !== vault || vault.state !== 'ready') {
        throw new VaultError('stale-operation');
      }

      this.dropWaitingFor(before);
      this.scopes.delete(previous);
      this.bindings.delete(previous);
      this.alternateScopes.delete(previous);
      this.scopes.get(next)?.vault.close(false);
      this.scopes.set(next, { vault, storage });
      this.bindings.set(next, after);
      this.alternateScopes.delete(next);
      const selected = isCurrent() && this.isSelected(before);

      if (selected) {
        this.selected.set({ id: next, version: session.version, ownerId: session.ownerId });
        this.clearDisplay();
      }

      this.catalog.update((current) => latestBindings(current, [after]));
      this.revision.update((value) => value + 1);

      return selected;
    });

    this.generationWrites.set(resource, write);

    try {
      const selected = await write;

      if (!selected || !isCurrent()) {
        throw new VaultError('stale-operation');
      }
    } finally {
      this.generationWrites.delete(resource);
    }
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

    if (!display) {
      await vault.authenticateEnvelope(envelope, mode);

      assertVaultCurrent(isCurrent);

      return;
    }

    await consumeVaultBytes(vault.decrypt(envelope.context, envelope, mode), isCurrent, (clear) =>
      this.cleartext.set(decodeVaultText(clear)),
    );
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

  localLatestBinding(key: Omit<KeyDomain, 'generation'>, lifetime?: AbortSignal): Promise<WrappingContext | undefined> {
    return this.readLocalBinding(async (storage, ownerId) => {
      const resource = keyDomainId(ownerId, { ...key, generation: 1 });

      // Read the stored wrapper after the account has finished updating its open scope.
      await this.generationWrites.get(resource)?.catch(() => undefined);

      return storage.getLatestKey(ownerId, key);
    }, lifetime);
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

    this.owner.bindCancellation(this.session.cancellation());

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

    this.dropWaitingFor(context);
    this.invalidate();
    this.clearDisplay();

    if (this.selected()?.id === id) {
      this.selected.set(null);
      this.phase.set('locked');
    }

    this.scopes.get(id)?.vault.lock(false);
    this.devices.get(custodyId(context))?.lock();
    this.revision.update((value) => value + 1);
    this.restorePrfIfClosed();
  }

  lockExplicitly(broadcast = true): void {
    if (this.owner !== this) {
      this.owner.lockExplicitly(broadcast);

      return;
    }

    this.explicitLocks.update((value) => value + 1);
    this.lock(broadcast);
  }

  lock(broadcast = true): void {
    if (this.owner !== this) {
      this.owner.lock(broadcast);

      return;
    }

    clearCombinedPrf(this.document.defaultView);

    const owner = localVaultOwner(this.session);

    if (broadcast && !this.scopes.size && owner) {
      broadcastVaultLock(owner);
    }

    this.lockScopes(broadcast);
  }

  dropWaitingFor(binding: WrappingContext): void {
    if (this.owner !== this) {
      this.owner.dropWaitingFor(binding);

      return;
    }

    clearCombinedPrfForBinding(this.document.defaultView, binding);

    const opening = this.householdOpening;
    const source = opening?.source;
    const droppedSource = source && this.sameResource(source, binding);

    if (opening && (this.sameResource(opening.primary, binding) || droppedSource)) {
      opening.cancel();
    }

    const preparation = this.pinPreparation;

    if (preparation && this.sameResource(preparation.source, binding)) {
      preparation.cancel();
    }

    const waiting = this.waitingPin();

    if (waiting && (this.sameResource(waiting.binding, binding) || this.sameResource(waiting.source, binding))) {
      this.waitingPin.set(null);
    }
  }

  private releaseUnselectedScopes(opening: HouseholdOpening | undefined): void {
    const openingScope = opening && keyDomainId(opening.primary.ownerId, opening.primary.key);
    const openingDevice = opening && custodyId(opening.primary);

    for (const [id, { vault }] of this.scopes) {
      if (id !== openingScope && (vault.state !== 'ready' || this.alternateScopes.get(id) === 'opening')) {
        vault.lock(false);
      }
    }
    for (const [id, device] of this.devices) {
      if (id !== openingDevice && !device.ready) {
        device.lock();
      }
    }
  }

  private lockScopes(broadcast: boolean): void {
    this.closed.abort();
    this.closed = new AbortController();
    this.waitingPin.set(null);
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

  private sameResource(first: WrappingContext, second: WrappingContext): boolean {
    return (
      keyDomainId(first.ownerId, { ...first.key, generation: 1 }) ===
      keyDomainId(second.ownerId, { ...second.key, generation: 1 })
    );
  }

  private async derivePeerPin(
    source: WrappingContext,
    target: Omit<KeyDomain, 'generation'>,
    pin: Uint8Array,
    abort: AbortSignal,
  ) {
    const primary = await this.localLatestBinding(target, abort);

    if (!primary || this.canResume(primary)) {
      return;
    }

    const binding = await this.pinBinding(primary, abort);

    if (!binding || !this.canResume(source)) {
      return;
    }

    const view = requireVaultView(this.document.defaultView, binding.origin);
    const key = await deriveWaitingPin(view.crypto, binding, pin, abort);
    const current = await this.localLatestBinding(target, abort);

    if (!current || this.canResume(current)) {
      return;
    }

    const currentPin = await this.pinBinding(current, abort);

    const sameWrapper = currentPin && wrappingAad(currentPin) === wrappingAad(binding);

    if (sameWrapper && !abort.aborted && this.canResume(source) && !this.canResume(current)) {
      this.waitingPin.set({ source, binding, key });
    }
  }

  private async pinBinding(primary: WrappingContext, abort: AbortSignal): Promise<WrappingContext | undefined> {
    const binding = await (primary.method === 'pin-argon2id' ? primary : this.localAlternate(primary, abort));

    return binding?.method === 'pin-argon2id' ? binding : undefined;
  }

  private async encryptText(context: DataContext, value: string, store: boolean): Promise<DataEnvelope> {
    const { vault, isCurrent } = this.active();

    return encryptVaultText(vault, context, value, store, isCurrent);
  }

  private async readLocalBinding(read: ReadVaultBinding, lifetime?: AbortSignal): Promise<WrappingContext | undefined> {
    const ownerId = localVaultOwner(this.session);

    if (!ownerId) {
      throw new VaultError('locked');
    }

    const session = this.identity(ownerId, lifetime);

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
    {
      initialize,
      pin,
      alternate,
      retainPin,
    }: {
      initialize?: boolean;
      pin?: Uint8Array;
      alternate?: WrappingContext;
      retainPin?: boolean;
    },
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

    this.owner.bindCancellation(this.session.cancellation());
    const id = keyDomainId(context.ownerId, context.key);
    const { vault } = await openBrowserScope({
      scopes: this.scopes,
      id,
      context,
      view,
      rpId,
      pin,
      retainPin,
      alternate,
      changedMethod:
        this.alternateScopes.has(id) !== Boolean(alternate) || this.bindings.get(id)?.method !== context.method,
      openStorage: () => openVaultStorage(this.database, session),
      onState: (created, state) => this.owner.updateScopeState(created, state),
      onLock: () => this.owner.lockExplicitly(false),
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

    if (state !== 'ready') {
      const sources = [this.pinPreparation?.source, this.waitingPin()?.source, this.householdOpening?.source];
      const source = sources.find(
        (entry) => entry && this.scopes.get(keyDomainId(entry.ownerId, entry.key))?.vault === vault,
      );

      if (source) {
        this.dropWaitingFor(source);
      }
    }

    this.restorePrfIfClosed();
  }

  private restorePrfIfClosed(): void {
    if (!this.openVault()) {
      restoreCombinedPrfExpiry(this.document.defaultView);
    }
  }

  private identity(ownerId: string, lifetime?: AbortSignal) {
    if (this.owner.activity?.expired()) {
      this.lock(false);
    }

    if (localVaultOwner(this.session) !== ownerId || this.session.cancellation().aborted) {
      this.lock();

      throw new VaultError('locked');
    }

    const epoch = lifetime ? undefined : this.epoch;
    const session = {
      ownerId,
      version: this.session.operationVersion(),
      signal:
        this.owner === this
          ? (lifetime ?? this.session.cancellation())
          : AbortSignal.any([lifetime ?? this.session.cancellation(), this.owner.closed.signal]),
    };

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

    if (!selected || this.owner.activity?.expired() || this.state() !== 'ready') {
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

  private current(
    epoch: number | undefined,
    session: { ownerId: string; version: number; signal: AbortSignal },
  ): boolean {
    return (
      (epoch === undefined || epoch === this.epoch) &&
      !this.owner.activity?.expired() &&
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
    if (this.openCustody()) {
      clearCombinedPrf(this.document.defaultView);
    }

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
    if (this.owner !== this || !this.openCustody()) {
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
    if (this.owner !== this) {
      return;
    }

    const version = this.session.operationVersion();
    const owner = localVaultOwner(this.session);

    clearCombinedPrfForOtherOwner(this.document.defaultView, owner);

    if (version === this.observedVersion && owner) {
      return;
    }

    this.observedVersion = version;
    this.dispose();
  });

  private readonly waitingPrfLifetime = effect(() => {
    if (this.owner !== this) {
      return;
    }

    const owner = localVaultOwner(this.session);

    if (owner && this.openVault()) {
      extendCombinedPrf(this.document.defaultView, owner, () => this.openVault() && !this.owner.activity?.expired());
    }
  });

  private readonly persistOpenVault = afterRenderEffect({
    write: () => {
      if (this.owner === this && this.openVault()) {
        void requestPersistentStorage(this.document);
      }
    },
  });
}
