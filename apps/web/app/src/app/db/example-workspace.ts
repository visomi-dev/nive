import { DOCUMENT } from '@angular/common';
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

import { VaultNoteDraft } from './vault-note-draft';
import { ExamplePrivateResource } from './example-private-resource';
import type { AccessDecision } from './example-membership';
import { openExampleBinding, readExampleBinding, openWithExamplePin } from './example-vault-enrollment';
import { ExampleVaultWorkspaces } from './example-vault-workspaces';
import { ExampleVaultProfile } from './example-vault-profile';
import { readExampleTarget, type ExampleTarget, type ExampleWorkspacePage } from './example-contracts';

/** Route-local orchestration; components only bind state and invoke domain actions. */
@Service({ autoProvided: false })
export class ExampleWorkspace {
  private readonly workspaceDirectory = inject(ExampleVaultWorkspaces);
  private readonly session = inject(Session);
  private readonly route = inject(ActivatedRoute);
  private readonly navigation = inject(Navigation);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly realtime = inject(BrowserRealtimeSession, { optional: true });
  private readonly syncStatus = inject(VaultSyncStatus);
  private readonly vaultView = inject(VaultNavigation);
  private readonly policy = inject(ExampleVaultProfile);

  private readonly rendered = signal(false);
  private readonly busyState = signal<'interactive' | 'background' | null>(null);
  private readonly noticeState = signal('');
  private readonly alternate = signal<WrappingContext | undefined>(undefined);
  private readonly binding = signal<WrappingContext | null>(null);
  private readonly methodLoaded = signal(false);
  private readonly backedScope = signal<'unknown' | 'empty' | 'enrolled'>('unknown');
  private readonly targetState = signal<ExampleTarget | null>(null);
  private readonly watchCursor = signal<number | null>(null);
  private readonly params = toSignal(this.route.queryParamMap, {
    initialValue: this.route.snapshot.queryParamMap,
  });

  readonly privateResource = inject(ExamplePrivateResource);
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
  private readonly canResumeTarget = computed(() => this.enrolled() && this.hasBinding());

  private readonly ownerId = this.session.user()?.id;
  private readonly version = this.session.operationVersion();
  private readonly cleanup = this.destroyRef.onDestroy(() => this.reset());

  private navigationSignal: AbortSignal | undefined;
  private controller = new AbortController();

  readonly pinDraft = signal('');
  readonly pinConfirmation = signal('');

  readonly objectBackups = computed(() => this.policy.current()?.objectBackups === true);
  readonly busy = computed(() => this.busyState() !== null);
  readonly available = computed(
    () => !this.navigation.active() && this.sameSession() && Boolean(this.policy.current()),
  );

  readonly editor = new VaultNoteDraft(this.document, this.privateResource, this.syncStatus);

  readonly editorReadOnly = computed(
    () => !this.available() || this.editor.readOnlyForAccess(this.busyState() === 'interactive'),
  );
  readonly showPrf = computed(
    () =>
      this.binding()?.method === 'passkey-prf' ||
      this.alternate()?.method === 'passkey-prf' ||
      (this.canChooseUnlockMethod() && canTryPrf(this.capabilities.prf())),
  );
  readonly canUnlockPin = computed(
    () => this.available() || (this.retainedPin() && !this.navigation.active() && this.sameSession()),
  );
  readonly vaultReady = computed(() => this.enrolled() && this.privateResource.ready());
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

  openWorkspace(workspace: ExampleWorkspacePage['items'][number]) {
    return this.run((cancel) => this.workspaceDirectory.openWorkspace(workspace, cancel, () => this.current(cancel)));
  }

  async discoverWorkspaces(after?: string): Promise<void> {
    await this.run((abortSignal) => this.workspaceDirectory.load(abortSignal, after));
  }

  selectPinSetup(selected = true): void {
    if (this.canInitialize() && !this.hasBinding()) {
      this.pinSetupSelected.set(selected);
    }
  }

  editPrivateText(value: string): void {
    if (this.available() && this.vaultReady() && !this.editor.readOnly()) {
      this.editor.edit(value);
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
      openWithExamplePin(this, { value, confirmation, initialize }, (pin) =>
        this.openSelectedVault(cancel, initialize, pin),
      ),
    );
  }

  async saveDraft(): Promise<void> {
    if (this.editor.value() === null || !this.vaultReady() || this.busy() || this.editorReadOnly()) {
      return;
    }

    await this.run((abortSignal) =>
      this.editor.persist(this.requiredTarget(), () => this.current(abortSignal), this.checkBackup),
    );
  }

  synchronize(flush = true): Promise<void> {
    return this.runSync((target) => this.privateResource.synchronize(target, flush));
  }

  resolveConflict(keep: boolean): Promise<void> {
    return this.runSync((target) =>
      keep ? this.privateResource.keepPending(target) : this.privateResource.useSynchronized(target),
    );
  }

  lock(): void {
    this.editor.clear();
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

    await openExampleBinding({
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

  private runSync(operation: (target: ExampleTarget) => Promise<void>, background = false): Promise<void> {
    return this.run((abortSignal) => {
      const target = this.requiredTarget();
      const work = () => operation(target);

      return this.editor.track(work, () => this.current(abortSignal), this.checkBackup);
    }, background);
  }

  private requiredTarget(allowLocal = false) {
    const target = this.target();

    if (!target || !(allowLocal ? this.canUnlockPin() : this.available())) {
      throw new VaultError('unavailable');
    }

    return target;
  }

  private async loadBinding(target: ExampleTarget, abortSignal: AbortSignal, localOnly = false): Promise<void> {
    const { state, alternate } = await readExampleBinding({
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
    if (
      abortSignal.aborted ||
      abortSignal !== this.controller.signal ||
      this.navigationSignal?.aborted ||
      this.navigationSignal !== this.navigation.context().cancellation ||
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
    this.editor.clear();
    this.clearPinInputs();
    this.pinSetupSelected.set(false);
    this.recoveryPin.set('');
    this.deleting.set(null);
    this.busyState.set(null);

    this.watchCursor.set(null);
    this.syncStatus.reset();
  }

  private async run(work: (signal: AbortSignal) => Promise<void>, background = false): Promise<void> {
    if (this.busy() || this.navigation.active()) {
      return;
    }

    const abortSignal = this.controller.signal;

    this.busyState.set(background ? 'background' : 'interactive');

    this.noticeState.set(background ? this.notice() : '');

    try {
      this.current(abortSignal);

      await work(abortSignal);
    } catch (error) {
      if (!abortSignal.aborted && abortSignal === this.controller.signal) {
        this.noticeState.set(vaultWorkspaceNotice(error, true, this.privateResource.pending(), this.binding()?.method));
      }
    } finally {
      if (abortSignal === this.controller.signal && !abortSignal.aborted) {
        this.busyState.set(null);
      }
    }
  }

  private readonly clearSessionState = effect(() => {
    this.session.operationVersion();
    const ready = this.vaultReady();

    if (ready) {
      this.syncStatus.setPending(this.privateResource.pending());
    } else {
      this.editor.clear();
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

    if (!target || !this.available() || this.watchEpoch() === null || !this.vaultReady()) {
      return;
    }

    const close = this.realtime?.watchVault(
      () => this.privateResource.watchProof(target),
      (cursor) =>
        this.watchCursor.update((pending) => (pending === 0 || cursor === 0 ? 0 : Math.max(pending ?? 0, cursor))),
    );

    if (!close) {
      untracked(this.checkBackup);
    }

    onCleanup(() => {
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
    if (this.editor.saveDue() && this.vaultReady() && !this.busy() && !this.editorReadOnly()) {
      untracked(() => void this.saveDraft());

      return;
    }

    // A sync queued during local unlock follows the workspace to the note view.
    this.navigation.context();
    const hint = this.watchCursor();
    const cursor = this.privateResource.verifiedCursor();
    const editing = this.route.firstChild?.snapshot.data['vaultUnlock'] === true || this.editor.value() !== null;
    const syncBlocked = this.busy() || this.privateResource.conflict();
    const backupCheck = hint === 0;

    if (
      hint !== null &&
      this.available() &&
      this.vaultReady() &&
      !editing &&
      !syncBlocked &&
      (backupCheck || !this.privateResource.pending())
    ) {
      untracked(() => {
        this.watchCursor.set(null);

        if (backupCheck || (cursor !== null && hint > cursor)) {
          void this.runSync((target) => this.privateResource.synchronize(target, this.privateResource.pending()), true);
        }
      });
    }
  });

  private readonly routeChanged = effect((onCleanup) => {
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
        const target = readExampleTarget(params);
        const policy = this.policy.hydrate();

        this.targetState.set(target);

        if (target) {
          await this.loadBinding(target, abortSignal, true);
        }

        if (!this.retainedPin()) {
          await policy;

          this.current(abortSignal);
        }

        if (target) {
          if (!this.bindingLoaded()) {
            await this.loadBinding(target, abortSignal);
          }

          if (this.canResumeTarget()) {
            const deferServer = !this.available();

            await this.privateResource.resume(target, this.policy.current()?.rpId ?? '', deferServer);

            this.current(abortSignal);

            if (deferServer) {
              this.checkBackup();
            }
          }
        } else {
          await this.workspaceDirectory.load(abortSignal);
        }
      });
    });
  });

  private readonly initialize = afterNextRender(() => this.rendered.set(true));
}
