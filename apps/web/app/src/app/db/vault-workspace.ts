import { HttpErrorResponse } from '@angular/common/http';
import { Service, afterNextRender, computed, DestroyRef, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { VaultError } from '@visomi-stack/shared-db';
import type { WrappingContext } from '@visomi-stack/shared-db';

import { Session } from '../auth/session/session';
import { BrowserRealtimeSession } from '../auth/session/browser-realtime-session';
import { Navigation } from '../shared/navigation';
import { canTryPrf, UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { vaultMessage, vaultWorkspaceNotice } from '../shared/vault/vault-messages';
import { VaultSyncStatus } from '../shared/vault/vault-sync-status';
import { VaultNavigation } from '../vault/vault-navigation';

import { VaultResource } from './vault-resource';
import type { AccessDecision } from './example-membership';
import { openVaultBinding, readVaultBinding, openWithVaultPin } from './vault-enrollment';
import { VaultWorkspaces } from './vault-workspaces';
import { VaultProfile } from './vault-profile';
import { readVaultTarget, type VaultTarget, type VaultWorkspacePage } from './vault-contracts';
import { isSyncConflict } from './vault-sync-conflict';

/** Route-local orchestration; components only bind state and invoke domain actions. */
@Service({ autoProvided: false })
export class VaultWorkspace {
  private readonly workspaceDirectory = inject(VaultWorkspaces);
  private readonly session = inject(Session);
  private readonly route = inject(ActivatedRoute);
  private readonly navigation = inject(Navigation);
  private readonly destroyRef = inject(DestroyRef);
  private readonly realtime = inject(BrowserRealtimeSession, { optional: true });
  private readonly syncStatus = inject(VaultSyncStatus);
  private readonly vaultView = inject(VaultNavigation);
  private readonly policy = inject(VaultProfile);

  private readonly rendered = signal(false);
  private readonly busyState = signal<'interactive' | 'background' | null>(null);
  private readonly noticeState = signal('');
  private readonly alternate = signal<WrappingContext | undefined>(undefined);
  private readonly binding = signal<WrappingContext | null>(null);
  private readonly methodLoaded = signal(false);
  private readonly backedScope = signal<'unknown' | 'empty' | 'enrolled'>('unknown');
  private readonly targetState = signal<VaultTarget | null>(null);
  private readonly watchCursor = signal<number | null>(null);
  private readonly params = toSignal(this.route.queryParamMap, {
    initialValue: this.route.snapshot.queryParamMap,
  });

  readonly privateResource = inject(VaultResource);

  private readonly watchEpoch = computed(() => this.privateResource.membership()?.registry.epoch ?? null);
  private readonly waitingForRotation = computed(
    () => this.privateResource.membership()?.registry.phase === 'rotating',
  );

  readonly hasBinding = computed(() => this.binding() !== null);

  private readonly canChooseUnlockMethod = computed(() => this.methodLoaded() && !this.hasBinding());

  readonly enrolled = computed(() => this.backedScope() === 'enrolled');

  readonly capabilities = inject(UnlockCapabilities);

  readonly pinSetupSelected = signal(false);

  readonly primaryPin = computed(() => this.binding()?.method === 'pin-argon2id');
  readonly showPin = computed(() => {
    const preferPin = this.capabilities.prf() === 'unavailable' || this.pinSetupSelected();

    return (
      this.primaryPin() || this.alternate()?.method === 'pin-argon2id' || (this.canChooseUnlockMethod() && preferPin)
    );
  });
  private readonly retainedPin = computed(() => this.enrolled() && this.hasBinding() && this.showPin());

  readonly available = computed(
    () => !this.navigation.active() && this.sameSession() && Boolean(this.policy.current()),
  );
  private readonly syncAvailable = computed(() => this.available() && this.syncStatus.networkOnline());

  private readonly personal = this.route.snapshot.data['personalVault'] === true;
  private readonly ownerId = this.session.user()?.id;
  private readonly version = this.session.operationVersion();
  private readonly cleanup = this.destroyRef.onDestroy(() => this.reset());

  private navigationSignal: AbortSignal | undefined;
  private controller = new AbortController();
  private reconciling: Promise<void> | undefined;

  readonly pinDraft = signal('');
  readonly pinConfirmation = signal('');

  readonly objectBackups = computed(() => this.policy.current()?.objectBackups === true);
  readonly busy = computed(() => this.busyState() !== null);
  readonly unlockMethod = computed(() => this.binding()?.method ?? this.alternate()?.method ?? null);
  readonly vaultReady = computed(() => this.enrolled() && this.privateResource.ready());
  readonly canWriteObject = computed(() => {
    const resource = this.privateResource;
    const editable = !resource.pending() || (!this.syncStatus.networkOnline() && resource.object()?.draft);
    const verified = resource.synchronized() || resource.verifiedCursor() !== null;

    return this.vaultReady() && !this.waitingForRotation() && !resource.conflict() && editable && verified;
  });
  readonly showPrf = computed(
    () =>
      this.binding()?.method === 'passkey-prf' ||
      this.alternate()?.method === 'passkey-prf' ||
      (this.canChooseUnlockMethod() && canTryPrf(this.capabilities.prf())),
  );
  readonly canUnlockPin = computed(
    () => this.available() || (this.retainedPin() && !this.navigation.active() && this.sameSession()),
  );
  readonly canInitialize = computed(
    () => this.methodLoaded() && this.objectBackups() && this.backedScope() === 'empty',
  );
  readonly resumingPinSetup = computed(() => this.canInitialize() && this.binding()?.method === 'pin-argon2id');
  readonly canPair = computed(() => this.available() && this.enrolled());
  readonly loading = computed(() => !this.rendered() || this.busy());
  readonly pairingParams = computed(() => {
    const target = this.targetState();

    return target ? { ...target, sample: 'vault-backup' } : target;
  });

  readonly backedSample = true;
  readonly vault = this.privateResource.vault;
  readonly hasAlternate = this.alternate.asReadonly();
  readonly deleting = this.workspaceDirectory.deleting;
  readonly recoveryPin = this.privateResource.recovery.pin;
  readonly bindingLoaded = this.methodLoaded.asReadonly();
  readonly workspaces = this.workspaceDirectory.page;
  readonly notice = this.noticeState.asReadonly();
  readonly target = this.targetState.asReadonly();

  async detectPersonal(): Promise<void> {
    await this.run(
      async (abortSignal) => {
        const policy = this.policy.hydrate();
        const target = await this.workspaceDirectory.personalTarget(abortSignal);

        await this.loadTarget(target, abortSignal, policy);

        this.methodLoaded.set(this.bindingLoaded() || target === null);
      },
      { propagate: true },
    );
  }

  async openPersonal(pin?: Uint8Array): Promise<void> {
    await this.run(
      async (abortSignal) => {
        const supported = pin ? this.showPin() && this.canUnlockPin() : this.showPrf() && this.available();

        if (!this.enrolled() || !this.hasBinding() || !supported) {
          throw new VaultError('unavailable');
        }

        await this.openSelectedVault(abortSignal, false, pin);
      },
      { propagate: true },
    );
  }

  async saveObject(value: string, revision: number, authorize: () => void): Promise<void> {
    if (this.busyState() === 'background') {
      await this.reconciling;
    }

    await this.run(
      async (abortSignal) => {
        const target = this.requiredTarget(true);

        if (!this.canWriteObject()) {
          throw new VaultError(this.privateResource.pending() ? 'revision-conflict' : 'unavailable');
        }

        const current = () => {
          this.current(abortSignal);
          authorize();
        };

        await this.privateResource.save(target, value, revision, current, !this.syncStatus.networkOnline());

        if (!this.syncAvailable()) {
          return;
        }

        try {
          await this.trackSync(() => this.privateResource.synchronize(target), abortSignal);
        } catch (error) {
          // The encrypted outbox retains the write across a failed backup and retries the same operation.
          if (!(error instanceof HttpErrorResponse) || error.status !== 0) {
            throw isSyncConflict(error) ? new VaultError('revision-conflict') : error;
          }
        }
      },
      { propagate: true },
    );
  }

  openWorkspace(workspace: VaultWorkspacePage['items'][number]) {
    return this.run((cancel) => this.workspaceDirectory.openWorkspace(workspace, () => this.current(cancel)));
  }

  async discoverWorkspaces(after?: string): Promise<void> {
    await this.run((abortSignal) => this.workspaceDirectory.load(abortSignal, after));
  }

  selectPinSetup(selected = true): void {
    if (this.canInitialize() && !this.hasBinding()) {
      this.pinSetupSelected.set(selected);
    }
  }

  createWorkspace() {
    return this.run((abortSignal) =>
      this.workspaceDirectory.createWorkspace(abortSignal, () => this.current(abortSignal)),
    );
  }

  deleteSelected() {
    return this.run((abortSignal) => this.workspaceDirectory.deleteSelected(abortSignal));
  }

  enrollRecovery() {
    return this.run(async (abortSignal) => {
      await this.privateResource.enrollWithMethod(this.requiredTarget(), this.binding()?.method);

      this.current(abortSignal);
      this.noticeState.set($localize`:@@vaultRecoveryEnabled:Your recovery key is ready to use.`);
    });
  }

  async changeMembership(decision: AccessDecision, success: string): Promise<boolean> {
    let committed = false;

    await this.run(async () => {
      await this.privateResource.changeAccess(this.requiredTarget(), decision);

      committed = true;
      this.noticeState.set(this.privateResource.ready() ? success : vaultMessage('unlock-to-update'));
    });

    return committed;
  }

  async unlock(initialize = false): Promise<void> {
    await this.run(async (abortSignal) => {
      if (!(initialize ? this.canInitialize() : this.enrolled() && this.showPrf())) {
        throw new VaultError('unavailable');
      }

      await this.openSelectedVault(abortSignal, initialize);
    });
  }

  async unlockWithPin(initialize = false): Promise<void> {
    const value = this.pinDraft();
    const confirmation = this.pinConfirmation();

    this.clearPinInputs();

    await this.run((cancel) =>
      openWithVaultPin(this, { value, confirmation, initialize }, (pin) =>
        this.openSelectedVault(cancel, initialize, pin),
      ),
    );
  }

  discardConflict(): Promise<void> {
    return this.runSync((target) => this.privateResource.useSynchronized(target));
  }

  lock(): void {
    this.clearPinInputs();
    this.vault.lock();
    this.privateResource.close();
  }

  private clearPinInputs(): void {
    this.pinDraft.set('');
    this.pinConfirmation.set('');
  }

  private async openSelectedVault(abortSignal: AbortSignal, initialize: boolean, pin?: Uint8Array) {
    const deferServer = Boolean(pin && !initialize && !this.available());
    const target = this.requiredTarget(deferServer);

    await openVaultBinding({
      resource: this.privateResource,
      target,
      rpId: this.policy.current()?.rpId ?? '',
      initialize,
      backed: true,
      deferServer,
      pin,
      refresh: () => this.loadBinding(target, abortSignal, deferServer),
      current: () => this.current(abortSignal),
      unsupportedPrf: () => this.capabilities.unavailable(),
    });

    if (deferServer) {
      this.checkBackup();
    }
  }

  private readonly checkBackup = () => this.watchCursor.set(this.vaultReady() ? 0 : null);

  private runSync(operation: (target: VaultTarget) => Promise<void>, background = false): Promise<void> {
    const request = this.run(
      (abortSignal) => {
        const target = this.requiredTarget();

        return this.trackSync(() => operation(target), abortSignal);
      },
      { background },
    );

    if (background) {
      this.reconciling = request;
    }

    return request;
  }

  private trackSync(work: () => Promise<void>, abortSignal: AbortSignal): Promise<void> {
    return this.syncStatus.track(work, {
      current: () => this.current(abortSignal),
      ready: this.vaultReady,
      synchronized: this.privateResource.synchronized,
      conflict: this.privateResource.conflict,
      retry: this.checkBackup,
    });
  }

  private requiredTarget(allowLocal = false) {
    const target = this.target();

    if (!target || !(allowLocal ? this.canUnlockPin() : this.available())) {
      throw new VaultError('unavailable');
    }

    return target;
  }

  private async loadBinding(target: VaultTarget, abortSignal: AbortSignal, localOnly = false): Promise<void> {
    const { state, alternate } = await readVaultBinding({
      vault: this.vault,
      directory: this.workspaceDirectory,
      target,
      abortSignal,
      localOnly,
      backed: true,
      current: () => this.current(abortSignal),
    });

    this.alternate.set(alternate);
    this.binding.set(state?.binding ?? null);
    this.backedScope.set(state?.phase ?? 'unknown');
    this.methodLoaded.set(Boolean(state));
  }

  private sameSession(): boolean {
    const { session, version, ownerId } = this;

    return session.full() && session.operationVersion() === version && session.user()?.id === ownerId;
  }

  private current(abortSignal: AbortSignal): void {
    const changingView =
      this.navigationSignal?.aborted === true || this.navigationSignal !== this.navigation.context().cancellation;

    if (
      abortSignal.aborted ||
      abortSignal !== this.controller.signal ||
      (!this.personal && changingView) ||
      this.navigation.active() ||
      !this.sameSession()
    ) {
      throw new VaultError('stale-operation');
    }
  }

  private reset(preserveTarget = false): void {
    this.controller.abort();
    this.controller = new AbortController();

    if (preserveTarget) {
      return;
    }

    this.noticeState.set('');

    this.privateResource.close();
    this.vault.release();
    this.binding.set(null);
    this.alternate.set(undefined);
    this.methodLoaded.set(false);
    this.backedScope.set('unknown');
    this.workspaceDirectory.reset();
    this.policy.reset();
    this.targetState.set(null);
    this.clearPinInputs();
    this.pinSetupSelected.set(false);
    this.recoveryPin.set('');
    this.deleting.set(null);
    this.busyState.set(null);

    this.watchCursor.set(null);
    this.syncStatus.reset();
  }

  private async run(
    work: (signal: AbortSignal) => Promise<void>,
    { background = false, propagate = false } = {},
  ): Promise<void> {
    if (this.busy() || this.navigation.active()) {
      if (propagate) {
        throw new VaultError('unavailable');
      }

      return;
    }

    const abortSignal = this.controller.signal;

    this.busyState.set(background ? 'background' : 'interactive');

    this.noticeState.set(background ? this.notice() : '');

    try {
      this.current(abortSignal);

      await work(abortSignal);
    } catch (error) {
      if (this.activeOperation(abortSignal)) {
        this.noticeState.set(vaultWorkspaceNotice(error, true, this.privateResource.pending(), this.binding()?.method));
      }

      if (propagate) {
        throw error;
      }
    } finally {
      if (this.activeOperation(abortSignal)) {
        this.busyState.set(null);
      }
    }
  }

  private activeOperation(abortSignal: AbortSignal): boolean {
    return !abortSignal.aborted && abortSignal === this.controller.signal;
  }

  private async loadTarget(
    target: VaultTarget | null,
    abortSignal: AbortSignal,
    policy: Promise<unknown>,
  ): Promise<void> {
    this.current(abortSignal);
    this.targetState.set(target);

    if (target) {
      await this.loadBinding(target, abortSignal, true);
    }

    if (!this.retainedPin()) {
      await policy;

      this.current(abortSignal);
    }

    if (!target) {
      return;
    }

    if (!this.bindingLoaded()) {
      await this.loadBinding(target, abortSignal);
    }

    const binding = this.binding();

    if (binding && this.enrolled()) {
      await this.resumeTarget(target, binding, abortSignal);
    }
  }

  private async resumeTarget(target: VaultTarget, binding: WrappingContext, abortSignal: AbortSignal): Promise<void> {
    const deferServer = !this.available();

    await this.privateResource.resume(target, binding, this.policy.current()?.rpId ?? '', deferServer);

    this.current(abortSignal);

    if (deferServer) {
      this.checkBackup();
    }
  }

  private readonly clearSessionState = effect(() => {
    this.session.operationVersion();
    const ready = this.vaultReady();

    if (ready) {
      this.syncStatus.setPending(this.privateResource.pending());
    } else {
      this.syncStatus.reset();

      // A locked vault can switch to the unlock view while a failed network request settles.
      if (this.busyState() === 'background' && !this.vault.ready()) {
        this.reset(true);
        this.busyState.set(null);
      }
    }

    if (!this.sameSession()) {
      untracked(() => this.reset());
    }
  });

  private readonly watchBackedVault = effect((onCleanup) => {
    const target = this.target();

    if (!target || !this.syncAvailable() || this.watchEpoch() === null || !this.vaultReady()) {
      return;
    }

    const needsSnapshot = untracked(this.privateResource.verifiedCursor) === null;
    const close = this.realtime?.watchVault(
      () => this.privateResource.watchProof(target),
      (cursor) =>
        this.watchCursor.update((pending) => (pending === 0 || cursor === 0 ? 0 : Math.max(pending ?? 0, cursor))),
      { checkOnFirstConnection: !needsSnapshot },
    );

    let watching = true;

    // A device without a verified snapshot needs a first pull even if the watcher is suspended.
    // Give any notification received during setup a chance to request the same pull.
    queueMicrotask(() => {
      if (watching && (!close || this.privateResource.verifiedCursor() === null)) {
        this.checkBackup();
      }
    });

    onCleanup(() => {
      watching = false;
      close?.();
      this.watchCursor.set(null);
    });
  });

  private readonly syncOnRotationHint = effect(() => {
    if (!this.waitingForRotation()) {
      return;
    }

    // The scope socket rejects subscriptions during rotation; the account socket can still wake reconciliation.
    this.realtime?.vaultPairingChanges();
    untracked(this.checkBackup);
  });

  private readonly syncOnVaultHint = effect(() => {
    // A sync queued during local unlock follows the workspace to the vault view.
    this.navigation.context();
    const hint = this.watchCursor();
    const cursor = this.privateResource.verifiedCursor();
    const onUnlockPage = !this.personal && this.route.firstChild?.snapshot.data['vaultUnlock'] === true;
    const syncBlocked = this.busy() || this.privateResource.conflict();
    const backupCheck = hint === 0;

    if (
      hint !== null &&
      this.syncAvailable() &&
      this.vaultReady() &&
      !onUnlockPage &&
      !syncBlocked &&
      (backupCheck || !this.privateResource.pending())
    ) {
      untracked(() => {
        this.watchCursor.set(null);

        if (backupCheck || cursor === null || hint > cursor) {
          void this.runSync((target) => this.privateResource.synchronize(target, this.privateResource.pending()), true);
        }
      });
    }
  });

  private readonly routeChanged = effect((onCleanup) => {
    if (this.personal) {
      return;
    }

    const params = this.params();
    const rendered = this.rendered();
    const navigating = this.navigation.active();
    const context = this.navigation.context();

    untracked(() => {
      const reuseOpenVault = this.vaultView.preservesTarget(context.id);

      this.reset(reuseOpenVault);
      this.navigationSignal = context.cancellation;
      const cancel = () => this.reset(this.vaultView.acceptView(this.target(), !this.busy() && this.sameSession()));

      context.cancellation.addEventListener('abort', cancel, { once: true });
      onCleanup(() => context.cancellation.removeEventListener('abort', cancel));

      if (!rendered || navigating || context.cancellation.aborted || reuseOpenVault) {
        return;
      }

      void this.run(async (abortSignal) => {
        const target = readVaultTarget(params);
        const policy = this.policy.hydrate();
        const directory = target ? undefined : this.workspaceDirectory.load(abortSignal);

        await Promise.all([this.loadTarget(target, abortSignal, policy), directory]);
      });
    });
  });

  private readonly initialize = afterNextRender(() => this.rendered.set(true));
}
