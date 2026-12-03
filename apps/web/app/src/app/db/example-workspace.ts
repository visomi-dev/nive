import { DOCUMENT } from '@angular/common';
import { Service, afterNextRender, computed, DestroyRef, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import type { z } from 'zod';
import { createOperationId, VaultError } from '@visomi-stack/shared-db';
import type { WrappingContext } from '@visomi-stack/shared-db';

import { Session } from '../auth/session/session';
import { BrowserRealtimeSession } from '../auth/session/browser-realtime-session';
import { Navigation } from '../shared/navigation';
import { DatabaseHttp } from '../shared/db/http';
import { UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { vaultMessage, vaultWorkspaceNotice } from '../shared/vault/vault-messages';
import { VaultSyncStatus } from '../shared/vault/vault-sync-status';

import { VaultExampleNavigation } from './example/vault/vault-example-navigation';
import { VaultNoteDraft } from './vault-note-draft';
import { ExamplePrivateResource } from './example-private-resource';
import type { AccessDecision } from './example-membership';
import { openWithBindingRefresh, withExamplePin } from './example-vault-enrollment';
import { ExampleVaultWorkspaces } from './example-vault-workspaces';
import { ExampleVaultProfile } from './example-vault-profile';
import {
  exampleLocalKey,
  exampleRecordsPath,
  readExampleTarget,
  cloudSchema,
  type ExampleTarget,
  type ExampleWorkspacePage,
} from './example-contracts';

/** Route-local orchestration; components only bind state and invoke domain actions. */
@Service({ autoProvided: false })
export class ExampleWorkspace {
  private readonly api = inject(DatabaseHttp);
  private readonly workspaceDirectory = inject(ExampleVaultWorkspaces);
  private readonly session = inject(Session);
  private readonly route = inject(ActivatedRoute);
  private readonly navigation = inject(Navigation);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly realtime = inject(BrowserRealtimeSession, { optional: true });
  private readonly syncStatus = inject(VaultSyncStatus);
  private readonly vaultView = inject(VaultExampleNavigation);
  private readonly policy = inject(ExampleVaultProfile);

  private readonly rendered = signal(false);
  private readonly busyState = signal<'interactive' | 'background' | null>(null);
  private readonly noticeState = signal('');
  private readonly binding = signal<WrappingContext | null>(null);
  private readonly methodLoaded = signal(false);
  private readonly backedScope = signal<'unknown' | 'empty' | 'enrolled'>('unknown');
  private readonly targetState = signal<ExampleTarget | null>(null);
  private readonly watchCursor = signal<number | null>(null);

  readonly privateResource = inject(ExamplePrivateResource);

  private readonly watchEpoch = computed(() => {
    const registry = this.privateResource.membership()?.registry;

    return registry?.phase === 'ready' ? registry.epoch : null;
  });

  readonly enrolled = computed(() => this.backedScope() === 'enrolled');

  readonly backedSample = this.route.snapshot.data['backedSample'] === true;
  private readonly retainedPin = computed(
    () => this.backedSample && this.enrolled() && this.binding()?.method === 'pin-argon2id',
  );

  private readonly params = this.backedSample
    ? toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap })
    : toSignal(this.route.paramMap, { initialValue: this.route.snapshot.paramMap });
  private readonly ownerId = this.session.user()?.id;
  private readonly version = this.session.operationVersion();
  private readonly cloud = signal<z.infer<typeof cloudSchema>['items'][number] | null>(null);
  private readonly cleanup = this.destroyRef.onDestroy(() => this.reset());

  private navigationSignal: AbortSignal | undefined;
  private controller = new AbortController();

  readonly capabilities = inject(UnlockCapabilities);

  readonly cloudDraft = signal('');
  readonly privateDraft = signal('');
  readonly pinDraft = signal('');
  readonly pinConfirmation = signal('');
  readonly pinSetupSelected = signal(false);

  readonly objectBackups = computed(() => this.policy.current()?.objectBackups === true);
  readonly busy = computed(() => this.busyState() !== null);
  readonly available = computed(
    () => !this.navigation.active() && this.sameSession() && this.policy.supports(this.backedSample),
  );

  readonly editor = new VaultNoteDraft(this.document, this.privateResource, this.syncStatus);
  readonly editorReadOnly = computed(
    () => !this.available() || this.editor.readOnlyForAccess(this.busyState() === 'interactive'),
  );

  readonly vault = this.privateResource.vault;
  readonly status = computed(() => vaultMessage(this.vault.state()));
  readonly showPin = computed(
    () =>
      this.methodLoaded() &&
      (this.binding()?.method === 'pin-argon2id' ||
        (!this.binding() && (this.capabilities.prf() === 'unavailable' || this.pinSetupSelected()))),
  );
  readonly showPrf = computed(
    () =>
      this.methodLoaded() &&
      (this.binding()?.method === 'passkey-prf' ||
        (!this.binding() && ['available', 'unknown'].includes(this.capabilities.prf()))),
  );
  readonly hasBinding = computed(() => this.binding() !== null);
  readonly canUnlockPin = computed(
    () => this.available() || (this.retainedPin() && !this.navigation.active() && this.sameSession()),
  );
  readonly vaultReady = computed(() => (!this.backedSample || this.enrolled()) && this.privateResource.ready());
  readonly canInitialize = computed(
    () =>
      this.methodLoaded() &&
      (this.backedSample ? this.objectBackups() && this.backedScope() === 'empty' : !this.hasBinding()),
  );
  readonly resumingPinSetup = computed(
    () => this.backedSample && this.canInitialize() && this.binding()?.method === 'pin-argon2id',
  );
  readonly canPair = computed(() => this.available() && (!this.backedSample || this.enrolled()));
  readonly loading = computed(() => !this.rendered() || this.busy());
  readonly pairingParams = computed(() => {
    const target = this.targetState();

    return this.backedSample && target ? { ...target, sample: 'vault-backup' } : target;
  });

  readonly deleting = this.workspaceDirectory.deleting;
  readonly recoveryPin = this.privateResource.recovery.pin;
  readonly bindingLoaded = this.methodLoaded.asReadonly();
  readonly workspaces = this.workspaceDirectory.page;
  readonly notice = this.noticeState.asReadonly();
  readonly target = this.targetState.asReadonly();

  openWorkspace(workspace: ExampleWorkspacePage['items'][number]) {
    return this.run((signal) => this.workspaceDirectory.openWorkspace(workspace, signal, () => this.current(signal)));
  }

  async discoverWorkspaces(after?: string): Promise<void> {
    await this.run((signal) => this.workspaceDirectory.load(signal, after));
  }

  selectPinSetup(): void {
    if (this.canInitialize() && !this.hasBinding()) {
      this.pinSetupSelected.set(true);
    }
  }

  editOperationalNote(value: string): void {
    this.cloudDraft.set(value);
  }

  editPrivateText(value: string): void {
    if (!this.backedSample) {
      this.privateDraft.set(value);
    } else if (this.available() && this.vaultReady() && !this.editor.readOnly()) {
      this.editor.edit(value);
    }
  }

  createWorkspace() {
    return this.run((signal) =>
      this.workspaceDirectory.createWorkspace(this.backedSample, signal, () => this.current(signal)),
    );
  }

  deleteSelected() {
    return this.run((signal) => this.workspaceDirectory.deleteSelected(signal));
  }

  enrollRecovery() {
    return this.run(async (signal) => {
      await this.privateResource.enrollWithMethod(this.requiredTarget(), this.binding()?.method);

      this.current(signal);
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

  async saveCloud(): Promise<void> {
    await this.run(async (signal) => {
      const target = this.requiredTarget();
      const current = this.cloud();
      const shared = {
        operationId: createOperationId(this.document.defaultView!.crypto),
        title: 'Synthetic operations',
        body: this.cloudDraft(),
        audience: 'owner',
      };

      await this.api.vault(
        exampleRecordsPath(target),
        current
          ? { ...shared, kind: 'update', id: current.id, expectedRevision: current.revision }
          : { ...shared, kind: 'create' },
        signal,
      );

      this.current(signal);

      await this.loadCloud(target, signal);

      this.current(signal);
      this.noticeState.set($localize`:@@persistenceCloudSaved:Saved the note. The server can read it.`);
    });
  }

  async unlock(initialize = false): Promise<void> {
    await this.run(async (signal) => {
      if (this.backedSample && !(initialize ? this.canInitialize() : this.enrolled() && this.hasBinding())) {
        throw new VaultError('unavailable');
      }

      await this.openSelectedVault(signal, initialize);
    });
  }

  async unlockWithPin(initialize = false): Promise<void> {
    const value = this.pinDraft();
    const confirmation = this.pinConfirmation();

    this.pinDraft.set('');
    this.pinConfirmation.set('');

    await this.run(async (signal) => {
      const resuming = this.resumingPinSetup();
      const pinSelected = resuming || this.pinSetupSelected();

      if (initialize && (!this.showPin() || (this.backedSample && (!this.canInitialize() || !pinSelected)))) {
        throw new VaultError('unsupported-prf');
      }

      await withExamplePin(value, initialize && !resuming ? confirmation : value, (pin) => {
        if (!initialize && this.backedSample && !this.enrolled()) {
          throw new VaultError('unavailable');
        }

        return this.openSelectedVault(signal, initialize, pin);
      });
    });
  }

  async saveDraft(): Promise<void> {
    if (
      !this.backedSample ||
      this.editor.value() === null ||
      !this.vaultReady() ||
      this.busy() ||
      this.editorReadOnly()
    ) {
      return;
    }

    await this.run((signal) =>
      this.editor.persist(this.requiredTarget(), () => this.current(signal), this.checkBackup),
    );
  }

  async savePrivate(): Promise<void> {
    await this.run(async (signal) => {
      await this.privateResource.save(this.requiredTarget(), this.privateDraft());

      this.current(signal);

      this.privateDraft.set('');
      this.noticeState.set(
        $localize`:@@vaultSaved:The encrypted change is stored on this device. Synchronization is a separate operation.`,
      );
    });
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
    this.privateDraft.set('');
    this.pinDraft.set('');
    this.pinConfirmation.set('');
    this.vault.lock();
    this.privateResource.close();
  }

  private async openSelectedVault(signal: AbortSignal, initialize: boolean, pin?: Uint8Array) {
    const deferServer = Boolean(pin && !initialize && !this.available());
    const target = this.requiredTarget(deferServer);
    const onlineMode = this.backedSample && !initialize && !pin ? 'verify' : 'sync';
    const mode = deferServer ? 'local' : onlineMode;

    await openWithBindingRefresh(
      () => this.privateResource.unlock(target, this.policy.current()?.rpId ?? '', initialize, pin, mode),
      () => this.loadBinding(target, signal, deferServer),
      () => this.current(signal),
      () => !pin && this.capabilities.unavailable(),
    );

    if (deferServer) {
      this.checkBackup();
    }
  }

  private readonly checkBackup = () => this.watchCursor.set(this.backedSample && this.vaultReady() ? 0 : null);

  private runSync(operation: (target: ExampleTarget) => Promise<void>, background = false): Promise<void> {
    return this.run((signal) => {
      const target = this.requiredTarget();
      const work = () => operation(target);

      return this.backedSample ? this.editor.track(work, () => this.current(signal), this.checkBackup) : work();
    }, background);
  }

  private requiredTarget(allowLocal = false) {
    const target = this.target();

    if (!target || !(allowLocal ? this.canUnlockPin() : this.available())) {
      throw new VaultError('unavailable');
    }

    return target;
  }

  private async loadBinding(target: ExampleTarget, signal: AbortSignal, localOnly = false): Promise<void> {
    const binding = await this.vault.localLatestBinding(exampleLocalKey(target));
    let state: { binding: WrappingContext | undefined; phase: 'unknown' | 'empty' | 'enrolled' } | undefined = {
      binding,
      phase: 'unknown',
    };

    if (this.backedSample) {
      const enrollment = localOnly
        ? this.workspaceDirectory.verifiedEnrollment(binding, signal)
        : this.workspaceDirectory.enrollment(target, binding, signal);
      const resolved = await enrollment;

      state = resolved;
    }

    this.current(signal);

    this.binding.set(state?.binding ?? null);
    this.backedScope.set(state?.phase ?? 'unknown');
    this.methodLoaded.set(Boolean(state));
  }

  private async loadCloud(target: ExampleTarget, signal: AbortSignal) {
    const raw = await this.api.vault(`${exampleRecordsPath(target)}?limit=1`, undefined, signal);

    this.current(signal);
    const value = cloudSchema.parse(raw).items[0] ?? null;

    this.cloud.set(value);
    this.cloudDraft.set(value?.body ?? '');
  }

  private sameSession(): boolean {
    const { session, version, ownerId } = this;

    return session.full() && session.operationVersion() === version && session.user()?.id === ownerId;
  }

  private current(signal: AbortSignal): void {
    if (
      signal.aborted ||
      signal !== this.controller.signal ||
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
    this.methodLoaded.set(false);
    this.backedScope.set('unknown');
    this.workspaceDirectory.reset();
    this.policy.reset();
    this.targetState.set(null);
    this.cloud.set(null);
    this.cloudDraft.set('');
    this.editor.clear();
    this.privateDraft.set('');
    this.pinDraft.set('');
    this.pinConfirmation.set('');
    this.pinSetupSelected.set(false);
    this.recoveryPin.set('');
    this.deleting.set(null);
    this.busyState.set(null);

    if (this.backedSample) {
      this.watchCursor.set(null);
      this.syncStatus.reset();
    }
  }

  private async run(work: (signal: AbortSignal) => Promise<void>, background = false): Promise<void> {
    if (this.busy() || this.navigation.active()) {
      return;
    }

    const signal = this.controller.signal;

    this.busyState.set(background ? 'background' : 'interactive');

    this.noticeState.set(background ? this.notice() : '');

    try {
      this.current(signal);

      await work(signal);
    } catch (error) {
      if (!signal.aborted && signal === this.controller.signal) {
        this.noticeState.set(vaultWorkspaceNotice(error, this.backedSample, this.privateResource.pending()));
      }
    } finally {
      if (signal === this.controller.signal && !signal.aborted) {
        this.busyState.set(null);
      }
    }
  }

  private readonly clearSessionState = effect(() => {
    this.session.operationVersion();
    const ready = this.vaultReady();

    if (!ready) {
      this.editor.clear();
      this.privateDraft.set('');

      if (this.backedSample) {
        this.syncStatus.reset();
      }
    } else if (this.backedSample) {
      this.syncStatus.setPending(this.privateResource.pending());
    }

    if (!this.sameSession()) {
      untracked(() => this.reset());
    }
  });

  private readonly watchBackedVault = effect((onCleanup) => {
    const target = this.target();

    if (!this.backedSample || !target || !this.available() || this.watchEpoch() === null || !this.vaultReady()) {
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

      void this.run(async (signal) => {
        const target = readExampleTarget(params);
        const policy = this.policy.hydrate();

        this.targetState.set(target);

        if (this.backedSample && target) {
          await this.loadBinding(target, signal, true);
        }

        if (!this.retainedPin()) {
          await policy;

          this.current(signal);
        }

        if (!this.backedSample && !this.available()) {
          return;
        }

        if (target) {
          if (!this.bindingLoaded()) {
            await this.loadBinding(target, signal);
          }

          if (!this.backedSample || (this.enrolled() && this.hasBinding())) {
            const deferServer = !this.available();

            await this.privateResource.resume(target, this.policy.current()?.rpId ?? '', deferServer);

            this.current(signal);

            if (deferServer) {
              this.checkBackup();
            }
          }

          if (!this.backedSample) {
            await this.loadCloud(target, signal);
          }
        } else if (this.backedSample) {
          await this.workspaceDirectory.load(signal);
        }
      });
    });
  });

  private readonly initialize = afterNextRender(() => {
    this.rendered.set(true);
    const view = this.document.defaultView;

    if (!this.backedSample || !view) {
      return;
    }

    view.addEventListener('online', this.checkBackup);
    this.destroyRef.onDestroy(() => view.removeEventListener('online', this.checkBackup));
  });
}
