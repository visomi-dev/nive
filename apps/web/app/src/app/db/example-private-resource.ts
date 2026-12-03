import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';
import { DOCUMENT } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import { DestroyRef, Service, computed, effect, inject, signal } from '@angular/core';
import { type SyncReplica, replicaId, type DeviceCustody } from '@visomi-stack/web-frontend-db';
import { VaultError, type DataEnvelope, type WrappingContext } from '@visomi-stack/shared-db';

import { Session } from '../auth/session/session';
import { AuthHttp } from '../auth/shared/http';
import { DatabaseHttp } from '../shared/db/http';
import { ClientDatabase } from '../shared/db/database';
import { VaultSession } from '../shared/vault/vault-session';
import { openLocalVault } from '../shared/vault/local-unlock';

import { exampleLocalKey, examplePrivatePath } from './example-contracts';
import type { ExampleTarget } from './example-contracts';
import {
  exampleReplica,
  prepareSyncWrite,
  pullExamplePages,
  watchBackup,
  synchronizeExampleReplica,
  acceptSynchronizedReplica,
  displayExampleEnvelope,
  readLocalNote,
  finishLocalOpen,
  type OpenMode,
} from './example-transport';
import { ExampleRecoverySetup } from './example-recovery-setup';
import { initializeExampleVault, pinInitializedVault } from './example-vault-enrollment';
import {
  installScopeHistory,
  readVaultMembership,
  refreshWhileOnline,
  updateVaultMembership,
  type AccessDecision,
  type CheckedMembership,
  type ExampleRoster,
  type VaultAccessView,
} from './example-membership';

export type { ExampleTarget } from './example-contracts';

type RestoreOptions = Pick<Parameters<typeof openLocalVault>[0], 'pin' | 'ownerId' | 'allowPasskey' | 'method'> & {
  abortSignal: AbortSignal;
};

/** Synthetic consumer of the common protocol. Its manifest is fixed in code, independent of a cloud response. */
@Service({ autoProvided: false })
export class ExamplePrivateResource {
  private readonly api = inject(DatabaseHttp);
  private readonly auth = inject(AuthHttp);
  private readonly database = inject(ClientDatabase);
  private readonly session = inject(Session);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly backupPage = inject(ActivatedRoute, { optional: true })?.snapshot.data['backedSample'] === true;

  private readonly pendingState = signal(false);
  private readonly synchronizedState = signal(false);
  private readonly conflictState = signal(false);
  private readonly verifiedCursorState = signal<number | null>(null);
  private readonly membershipState = signal<VaultAccessView | null>(null);
  private readonly verifyingUnlock = signal(false);
  private readonly generationUpdateState = signal(false);

  readonly vault = inject(VaultSession);

  private readonly cleanup = this.destroyRef.onDestroy(() => {
    this.close();
    this.vault.release();
  });

  private storage: IndexedDbReplicaStorage | undefined;
  private replica: SyncReplica | undefined;
  private custody: DeviceCustody | undefined;
  private binding: WrappingContext | undefined;
  private controller = new AbortController();
  private target: ExampleTarget | undefined;
  private version = 0;
  private openingRegistry: ExampleRoster | undefined;

  readonly ready = computed(() => this.vault.ready() && !this.generationUpdateState() && !this.verifyingUnlock());

  readonly recovery = new ExampleRecoverySetup(this.api, this.vault, this.database);
  readonly pending = this.pendingState.asReadonly();
  readonly synchronized = this.synchronizedState.asReadonly();
  readonly conflict = this.conflictState.asReadonly();
  readonly verifiedCursor = this.verifiedCursorState.asReadonly();
  readonly membership = this.membershipState.asReadonly();

  async enrollWithMethod(target: ExampleTarget, method?: WrappingContext['method']) {
    const access = this.active(target);

    this.vault.requirePrimary(access.binding);

    const committed = await this.recovery.enroll(examplePrivatePath(target), access, method);
    const { registry } = await this.refreshMembership(target, committed);

    this.openingRegistry = registry;
  }

  async watchProof(target: ExampleTarget) {
    const registry = this.membershipState()?.registry;

    return registry && watchBackup(this.session, this.active(target), registry);
  }

  async unlock(
    target: ExampleTarget,
    rpId: string,
    initialize: boolean,
    pin?: Uint8Array,
    { mode = 'sync', method }: { mode?: OpenMode; method?: WrappingContext['method'] } = {},
  ) {
    const updateRequired = this.generationUpdateState();

    this.close();
    this.generationUpdateState.set(updateRequired);
    this.vault.release();
    const abortSignal = this.controller.signal;

    this.target = { ...target };
    this.version = this.session.operationVersion();
    const view = this.document.defaultView;
    const ownerId = this.session.user()?.id;

    if (!view || !ownerId || !this.session.full()) {
      throw new VaultError('unavailable');
    }

    if (!initialize) {
      this.verifyingUnlock.set(Boolean(method));

      try {
        await this.restoreLocal(target, rpId, {
          pin,
          ownerId,
          abortSignal,
          allowPasskey: mode === 'verify' || !pin,
          method,
        });

        await finishLocalOpen(mode, pin, {
          sync: () => this.synchronize(target, false, true),
          verify: () => this.refreshOnOpen(target, Boolean(pin), !pin),
        });
      } finally {
        if (!abortSignal.aborted) {
          this.verifyingUnlock.set(false);
        }
      }

      return;
    }

    const { binding, custody, registry, anchor } = await initializeExampleVault({
      path: examplePrivatePath(target),
      target,
      view,
      ownerId,
      rpId,
      pin,
      api: this.api,
      auth: this.auth,
      vault: this.vault,
      backedSample: this.backupPage,
      recovery: this.recovery,
      signal: AbortSignal.any([abortSignal, this.session.cancellation()]),
      current: () => this.current(abortSignal),
    });
    const { storage, verified } = await pinInitializedVault({
      database: this.database,
      vault: this.vault,
      ownerId,
      target,
      binding,
      custody,
      registry,
      anchor,
      abortSignal,
      current: () => this.current(abortSignal),
    });

    this.selectReplica(examplePrivatePath(target), binding, custody, storage, registry.epoch);
    this.membershipState.set({ registry, verified, deviceId: binding.deviceId });
    this.openingRegistry = registry;

    if (!this.backupPage) {
      await this.synchronize(target, false);
    }
  }

  async save(target: ExampleTarget, value: string): Promise<void> {
    if (this.membershipState()?.registry.phase === 'rotating') {
      throw new VaultError('unavailable');
    }

    const { storage, replica, id, signal: abortSignal } = this.active(target);
    const pending = await storage.pending(id);

    this.current(abortSignal);

    if (pending) {
      throw new VaultError('revision-conflict');
    }

    const prepared = await this.prepare(target, value);

    this.current(abortSignal);

    await replica.enqueue(prepared);

    this.current(abortSignal);

    await this.vault.readEnvelope(prepared.envelope);

    this.current(abortSignal);

    this.pendingState.set(true);
    this.synchronizedState.set(false);
  }

  async keepPending(target: ExampleTarget): Promise<void> {
    const { registry } = await this.refreshMembership(target);

    const { storage, replica, id, signal: abortSignal } = this.active(target);
    const pending = await storage.pending(id);

    this.current(abortSignal);

    if (pending?.envelope.context.objectId !== target.objectId) {
      throw new VaultError('revision-conflict');
    }

    await this.show(pending.envelope, target);

    this.current(abortSignal);

    const value = this.vault.plaintext();

    await pullExamplePages(replica, this.backupPage, () => this.current(abortSignal));

    this.current(abortSignal);

    const replacement = await this.prepare(target, value);

    this.current(abortSignal);

    await replica.resolve(pending.operationId, replacement);

    this.current(abortSignal);

    this.conflictState.set(false);

    this.openingRegistry = registry;

    await this.synchronize(target);
  }

  async useSynchronized(target: ExampleTarget): Promise<void> {
    await this.refreshMembership(target);

    const access = this.active(target);
    const envelope = await acceptSynchronizedReplica(
      access,
      target.objectId,
      this.backupPage,
      () => this.current(access.signal),
      (value) => this.show(value, target),
    );

    if (!envelope) {
      this.vault.clearDisplay();
    }

    this.conflictState.set(false);
    this.pendingState.set(false);
    this.synchronizedState.set(true);
  }

  async synchronize(target: ExampleTarget, flush = true, allowPasskey = false): Promise<void> {
    const openingRegistry = this.openingRegistry;

    this.openingRegistry = undefined;

    const { registry } = await (openingRegistry
      ? { registry: openingRegistry }
      : this.refreshMembership(target, undefined, allowPasskey));

    if (registry.phase === 'rotating') {
      return;
    }

    const access = this.active(target);
    const result = await synchronizeExampleReplica({
      access,
      objectId: target.objectId,
      flush,
      backed: this.backupPage,
      current: () => this.current(access.signal),
      onPending: (envelope) => this.observePending(access.binding, envelope),
      onConflict: () => this.conflictState.set(true),
    });

    if (!result.synced) {
      if (result.envelope) {
        await this.show(result.envelope, target);
      }

      return;
    }

    this.verifiedCursorState.set(result.cursor);

    if (result.envelope) {
      await this.show(result.envelope, target);
    } else {
      this.vault.clearDisplay();
    }

    this.pendingState.set(false);
    this.synchronizedState.set(true);
    this.conflictState.set(false);
  }

  close(): void {
    this.conflictState.set(false);
    this.controller.abort();
    this.controller = new AbortController();
    this.replica?.stop();
    this.replica = undefined;
    this.storage?.close();
    this.storage = undefined;
    this.custody = undefined;
    this.binding = undefined;
    this.target = undefined;
    this.pendingState.set(false);
    this.synchronizedState.set(false);
    this.verifiedCursorState.set(null);
    this.membershipState.set(null);
    this.generationUpdateState.set(false);
    this.verifyingUnlock.set(false);
    this.openingRegistry = undefined;
  }

  async resume(target: ExampleTarget, rpId: string, deferServer = false): Promise<void> {
    this.close();
    const abortSignal = this.controller.signal;

    this.version = this.session.operationVersion();

    const binding = await this.vault.localLatestBinding(exampleLocalKey(target));

    this.current(abortSignal);

    if (!binding || !this.vault.canResume(binding)) {
      return;
    }

    this.target = { ...target };

    await this.restoreLocal(target, rpId, {
      pin: undefined,
      ownerId: binding.ownerId,
      abortSignal: this.controller.signal,
    });

    return deferServer ? undefined : this.refreshOnOpen(target);
  }

  async changeAccess(target: ExampleTarget, decision: AccessDecision): Promise<void> {
    const context = this.active(target);

    this.vault.requirePrimary(context.binding);
    const path = examplePrivatePath(target);

    const refresh = (committed?: CheckedMembership) => this.refreshMembership(target, committed);

    const registry = await updateVaultMembership(this.api, path, context, decision, refresh);

    this.openingRegistry = this.ready() ? registry : undefined;
  }

  private observePending(binding: WrappingContext, envelope?: DataEnvelope): void {
    this.pendingState.set(Boolean(envelope));

    if (envelope && envelope.context.key.generation < binding.key.generation) {
      this.vault.requirePrimary(binding);
    }
  }

  private rejectAlternate(error: unknown, abortSignal: AbortSignal): void {
    const binding = this.binding;

    if (abortSignal.aborted || !binding || !(error instanceof VaultError) || error.code !== 'primary-required') {
      return;
    }

    this.vault.lockContext(binding);
    this.replica?.stop();
    this.generationUpdateState.set(true);
  }

  private async refreshOnOpen(target: ExampleTarget, pin = false, allowPasskey = false) {
    const { id, storage } = this.active(target);
    const retained = await (this.backupPage && pin && storage.hasVerifiedControl(id));

    return refreshWhileOnline(async () => {
      const { registry } = await this.refreshMembership(target, undefined, allowPasskey);

      this.openingRegistry = registry;
    }, Boolean(retained));
  }

  private async refreshMembership(target: ExampleTarget, committed?: CheckedMembership, allowPasskey = false) {
    this.openingRegistry = undefined;
    const { binding, storage, id, signal: abortSignal, custody } = this.active(target);
    const path = examplePrivatePath(target);
    const access = await readVaultMembership(
      this.api,
      this.vault,
      path,
      { binding, storage, signal: abortSignal, custody },
      { expected: exampleLocalKey(target), committed, allowPasskey },
    ).catch((error: unknown) => {
      this.current(abortSignal);

      const code = error instanceof VaultError ? error.code : undefined;

      this.rejectAlternate(error, abortSignal);
      const unlockRequired = code === 'unlock-to-update';
      const passkeyCancelled = allowPasskey && code === 'cancelled';

      if (unlockRequired || passkeyCancelled) {
        this.replica?.stop();
        this.generationUpdateState.set(true);

        if (committed && unlockRequired) {
          return { ...committed, deferred: true as const };
        }
      }

      throw error;
    });

    if ('deferred' in access) {
      return access;
    }

    const { registry, verified } = access;

    this.current(abortSignal);

    if (!access.binding) {
      this.vault.lockContext(binding);
      this.close();

      throw new VaultError('recovery-required');
    }

    this.binding = access.binding;

    if (access.grants && this.vault.openedWithPrimary(access.binding)) {
      await installScopeHistory(this.vault, access.binding, custody, access.grants);
    }

    await storage.advanceControl(id, { epoch: registry.epoch, generation: registry.key.generation });

    this.current(abortSignal);

    if (access.binding !== binding) {
      this.selectReplica(path, access.binding, custody, storage, registry.epoch);
    }

    this.membershipState.set({ registry, verified, deviceId: access.binding.deviceId });
    this.generationUpdateState.set(false);

    return { registry, verified };
  }

  /** Open retained local state before checking for a newer signed generation. */
  private async restoreLocal(
    target: ExampleTarget,
    rpId: string,
    { abortSignal, ...options }: RestoreOptions,
  ): Promise<void> {
    const {
      binding: local,
      custody,
      storage,
      pinned,
    } = await openLocalVault({
      vault: this.vault,
      database: this.database,
      key: exampleLocalKey(target),
      rpId,
      ...options,
      signal: abortSignal,
      current: () => this.current(abortSignal),
    });

    const id = replicaId(local.ownerId, local.key, local.key.scope);

    this.selectReplica(examplePrivatePath(target), local, custody, storage, pinned.epoch);

    const { envelope, pending } = await readLocalNote(storage, id, target.objectId);

    this.current(abortSignal);
    this.pendingState.set(pending);

    if (envelope) {
      await this.show(envelope, target);
    }

    this.current(abortSignal);
    this.verifiedCursorState.set(this.backupPage && pinned.cursor > 0 ? pinned.cursor : null);
  }

  private selectReplica(
    path: string,
    binding: WrappingContext,
    custody: DeviceCustody,
    storage: IndexedDbReplicaStorage,
    minimumEpoch: number,
  ) {
    const abortSignal = this.controller.signal;

    this.binding = binding;
    this.custody = custody;
    this.storage = storage;
    this.replica?.stop();
    this.replica = exampleReplica({
      api: this.api,
      session: this.session,
      path,
      crypto: this.document.defaultView!.crypto,
      custody,
      binding,
      storage,
      vault: this.vault,
      registry: () => this.membershipState()?.registry,
      minimumEpoch,
      current: () => this.current(abortSignal),
    });
  }

  private async prepare(target: ExampleTarget, value: string) {
    const context = this.active(target);
    const current = () => this.current(context.signal);
    const write = await prepareSyncWrite(context, this.vault, target.objectId, value, current);

    current();

    if (!this.ready()) {
      throw new VaultError('stale-operation');
    }

    return write;
  }

  private async show(envelope: DataEnvelope, target: ExampleTarget): Promise<void> {
    const { binding, signal: abortSignal } = this.active(target);

    try {
      await displayExampleEnvelope(this.vault, binding, target.objectId, envelope);
    } catch (error) {
      this.rejectAlternate(error, abortSignal);

      throw error;
    }

    this.current(abortSignal);
  }

  private active(target: ExampleTarget) {
    const storage = this.storage;
    const replica = this.replica;
    const binding = this.binding;
    const custody = this.custody;
    const view = this.document.defaultView;

    if (
      !storage ||
      !replica ||
      !binding ||
      !custody ||
      !view ||
      !this.vault.ready() ||
      !this.session.full() ||
      this.session.user()?.id !== binding.ownerId
    ) {
      throw new VaultError('locked');
    }

    this.current(this.controller.signal);

    if (
      target.tenantId !== this.target?.tenantId ||
      target.scopeId !== this.target.scopeId ||
      target.objectId !== this.target.objectId
    ) {
      throw new VaultError('stale-operation');
    }

    return {
      storage,
      replica,
      binding,
      custody,
      view,
      signal: this.controller.signal,
      id: replicaId(binding.ownerId, binding.key, binding.key.scope),
    };
  }

  private current(abortSignal: AbortSignal): void {
    if (
      abortSignal.aborted ||
      abortSignal !== this.controller.signal ||
      !this.session.full() ||
      this.session.operationVersion() !== this.version
    ) {
      throw new VaultError('stale-operation');
    }
  }

  private readonly accountChanged = effect(() => {
    this.session.operationVersion();
    const ready = this.vault.ready();

    if (!this.session.full() || (this.binding && !ready)) {
      this.close();
    }
  });
}
