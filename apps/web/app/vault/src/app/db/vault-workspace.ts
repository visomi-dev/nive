import type { Ledger } from '@nive/finance';
/* eslint-disable max-lines -- The route workspace owns access, sync and cancellation together. */
import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Service,
  afterNextRender,
  afterRenderEffect,
  computed,
  DestroyRef,
  InjectionToken,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, type ParamMap } from '@angular/router';
import { firstValueFrom, from, fromEvent, takeUntil } from 'rxjs';
import { VaultError } from '@visomi-stack/shared-db';
import type { SyncObjectWrite } from '@visomi-stack/web-frontend-db';
import type { WrappingContext } from '@visomi-stack/shared-db';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { DocumentWork } from '@nive/web-angular/shared/document-work';
import { Navigation } from '@nive/web-angular/shared/navigation';
import { Session, localVaultOwner } from '@nive/web-angular/auth/session/session';

import { vaultFragmentTarget } from '../vault/vault-selection';
import { vaultRateLimit } from '../shared/db/http';
import { VaultUnlockPaused, isTransientVaultFailure } from '../shared/db/vault-retry';
import { combinedPrfUnavailable, pendingCombinedCredential, useSinglePrf } from '../shared/passkey/combined-prf';
import { WaitingPinFailed } from '../shared/vault/waiting-pin';
import { listVaultPasskeyIds } from '../shared/vault/unlock-passkeys';
import { canTryPrf, UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { vaultErrorCode, vaultMessage, vaultWorkspaceNotice } from '../shared/vault/vault-messages';
import { VaultSyncStatus } from '../shared/vault/vault-sync-status';
import { VaultNavigation } from '../vault/vault-navigation';
import { BrowserRealtimeSession } from '../shared/realtime/browser-realtime-session';
import { HomeOpening } from '../home/opening/home-opening';

import type { RetirementDraftConsent } from './vault-pin-retirement';
import { PendingUploadError, VaultResource, householdVaultScope } from './vault-resource';
import type { AccessDecision } from './example-membership';
import { openVaultBinding, readVaultBinding, openWithVaultPin } from './vault-enrollment';
import { VaultWorkspaces } from './vault-workspaces';
import { VaultProfile } from './vault-profile';
import { DeferredRecoveryRequired } from './deferred-recovery';
import { keepAllRecoveryWords, keepRecoveryWords, recoveryOutcomeUnknown } from './recovery-enrollment-status';
import {
  HouseholdSaveDeferred,
  personalLedgerObjectId,
  readVaultTarget,
  vaultAddress,
  vaultPrivatePath,
  scopeSchema,
  type VaultTarget,
  type VaultWorkspacePage,
} from './vault-contracts';
import { isSyncConflict } from './vault-sync-conflict';
import { VaultSpaceNotices } from './vault-space-notices';
import { watchBackedVault } from './vault-transport';

class VaultSyncFailure extends Error {
  constructor(
    readonly target: VaultTarget,
    cause: unknown,
  ) {
    super('Vault sync failed', { cause });
  }
}

export const backgroundHousehold = new InjectionToken<boolean>('Background Household view');

/** Route-local orchestration; components only bind state and invoke domain actions. */
@Service({ autoProvided: false })
export class VaultWorkspace {
  private readonly document = inject(DOCUMENT);
  private readonly auth = inject(AuthHttp, { optional: true });
  private readonly workspaceDirectory = inject(VaultWorkspaces);
  private readonly session = inject(Session);
  private readonly route = inject(ActivatedRoute);
  private readonly navigation = inject(Navigation);
  private readonly destroyRef = inject(DestroyRef);
  private readonly documentWork = inject(DocumentWork);
  private readonly realtime = inject(BrowserRealtimeSession, { optional: true });
  private readonly spaceNotices = inject(VaultSpaceNotices);
  private readonly syncStatus = inject(VaultSyncStatus);
  private readonly vaultView = inject(VaultNavigation);
  private readonly policy = inject(VaultProfile);
  private readonly homeOpening = inject(HomeOpening);
  private readonly background = inject(backgroundHousehold, { optional: true }) === true;

  private readonly rendered = signal(false);
  private readonly householdDiscovery = signal(true);
  private readonly unlockRetryAt = signal<number | 'ready' | null>(null);
  private readonly busyState = signal<'interactive' | 'background' | null>(null);
  private readonly noticeState = signal<{
    message: string;
    withRecovery?: boolean;
    wrongPin?: boolean;
    syncPath?: string;
  } | null>(null);
  private readonly alternate = signal<WrappingContext | undefined>(undefined);
  private readonly binding = signal<WrappingContext | null>(null);
  private readonly recoveryWords = signal<boolean | undefined>(undefined);
  private readonly methodLoaded = signal(false);
  private readonly backedScope = signal<'unknown' | 'empty' | 'enrolled'>('unknown');
  private readonly targetState = signal<VaultTarget | null>(null);
  private readonly pendingPersonalSetupState = signal(false);
  private readonly discoveredHousehold = signal(false);
  private readonly watchCursor = signal<number | null>(null);
  private readonly params = toSignal(this.route.queryParamMap, {
    initialValue: this.route.snapshot.queryParamMap,
  });
  private readonly routeParams = toSignal(this.route.paramMap, { initialValue: this.route.snapshot.paramMap });
  private readonly checklistPending = signal(false);
  private readonly checklistReverification = signal(false);
  private readonly pinUnlockAttempted = signal(false);

  private readonly checklistScreen = computed(() => this.routeParams()?.get('screen') === 'purchases/detail');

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
  private readonly networkAuthorized = computed(() => this.session.full() && this.syncStatus.networkOnline());
  private readonly householdVerified = computed(
    () => this.networkAuthorized() && !this.checklistReverification() && Boolean(this.privateResource.membership()),
  );

  readonly household =
    inject(householdVaultScope, { optional: true }) ?? this.route.snapshot.data['householdVault'] === true;
  private readonly authorized = computed(
    () =>
      this.sameSession() &&
      this.session.full() &&
      Boolean(this.policy.current()) &&
      (!this.household || this.networkAuthorized()),
  );
  private readonly leavingChecklist = computed(
    () =>
      this.household &&
      this.checklistScreen() &&
      this.checklistPending() &&
      this.authorized() &&
      this.privateResource.ready(),
  );

  readonly vaultReady = computed(
    () => this.enrolled() && this.privateResource.ready() && (!this.household || this.householdVerified()),
  );
  private readonly waitingPinOpening = signal<Promise<void> | null>(null);

  readonly busy = computed(() => this.busyState() !== null);

  readonly vault = this.privateResource.vault;

  readonly awaitingHouseholdVerification = computed(() => {
    const binding = this.binding();

    return (
      this.household &&
      !this.vaultReady() &&
      !this.waitingPinOpening() &&
      this.enrolled() &&
      Boolean(binding && this.vault.canResume(binding)) &&
      (this.busy() || this.syncStatus.phase() === 'retry')
    );
  });
  private readonly canSync = computed(
    () => this.vaultReady() || (this.awaitingHouseholdVerification() && this.privateResource.ready()),
  );
  private readonly writableObject = computed(() => {
    const resource = this.privateResource;
    const editable = !resource.pending() || (!this.networkAuthorized() && resource.object()?.draft);
    const verified = resource.synchronized() || resource.verifiedCursor() !== null;

    return this.vaultReady() && !this.waitingForRotation() && !resource.conflict() && editable && verified;
  });

  private readonly offlinePersonal = this.route.snapshot.data['offlinePersonal'] === true;
  private readonly keepingWorkspaceView = computed(
    () => (this.household || this.offlinePersonal) && this.vaultView.preservesTarget(this.navigation.context().id),
  );
  private readonly watchingAvailable = computed(
    () => this.authorized() && this.networkAuthorized() && (!this.navigation.active() || this.keepingWorkspaceView()),
  );
  private readonly unlockRetryPending = computed(() => typeof this.unlockRetryAt() === 'number');

  private readonly peerPinAfterRender = signal<(() => Promise<void>) | null>(null);
  private readonly personal =
    !this.household &&
    (this.route.snapshot.data['personalVault'] === true || inject(householdVaultScope, { optional: true }) === false);
  private readonly ownerId = localVaultOwner(this.session, this.offlinePersonal);
  private readonly version = this.session.operationVersion();
  private readonly cleanup = this.destroyRef.onDestroy(() => {
    this.startPeerPin();
    this.reset();
  });
  private readonly protectOperation = this.documentWork.protect(
    () => this.busy() || this.checklistPending() || this.pinSetupSelected() || Boolean(this.peerPinAfterRender()),
    this.destroyRef,
  );

  private checklistOperation = false;
  private navigationSignal: AbortSignal | undefined;
  private defaultHousehold: VaultTarget | undefined;
  private controller = new AbortController();
  private membershipChange: AbortSignal | undefined;
  private reconciling: Promise<void> | undefined;

  readonly pinDraft = signal('');
  readonly pinConfirmation = signal('');
  readonly preparingVault = signal(false);
  readonly missingPasskey = signal(false);
  readonly needsFirstPasskey = signal(false);

  readonly pinUnlockBusy = computed(() => this.busy() && !this.waitingPinOpening());
  readonly retainedHouseholdChecklist = computed(
    () =>
      this.household &&
      this.checklistScreen() &&
      this.sameSession() &&
      this.privateResource.ready() &&
      Boolean(this.privateResource.membership()) &&
      this.checklistReverification(),
  );
  readonly available = computed(() => !this.navigation.active() && this.authorized());
  readonly syncAvailable = computed(() => this.available() && this.networkAuthorized());
  readonly objectBackups = computed(() => this.policy.current()?.objectBackups === true);
  readonly interactiveBusy = computed(() => this.busyState() === 'interactive');
  readonly unlockMethod = computed(() => this.binding()?.method ?? this.alternate()?.method ?? null);
  // A retained replica can be readable while the interactive vault resume is still running.
  readonly canWriteObject = computed(() => !this.interactiveBusy() && this.writableObject());
  readonly pendingHouseholdUpload = computed(() => {
    const resource = this.privateResource;

    if (
      !this.household ||
      !this.vaultReady() ||
      this.waitingForRotation() ||
      !resource.pending() ||
      resource.conflict()
    ) {
      return false;
    }

    const object = resource.object();

    return object?.household?.version === 3 || (object?.text === null && resource.householdBlocksEnabled());
  });
  readonly showPrf = computed(
    () =>
      this.binding()?.method === 'passkey-prf' ||
      this.alternate()?.method === 'passkey-prf' ||
      (this.canChooseUnlockMethod() && canTryPrf(this.capabilities.prf())),
  );
  readonly canUnlockPasskey = computed(
    () => !this.unlockRetryPending() && this.showPrf() && (this.available() || this.canUnlockLocally(false)),
  );
  readonly canUnlockPin = computed(
    () => !this.unlockRetryPending() && (this.available() || this.canUnlockLocally(this.retainedPin())),
  );
  readonly unlockPaused = computed(() => this.unlockRetryAt() !== null);
  readonly unlockPauseMessage = computed(() => {
    if (!this.unlockPaused()) {
      return '';
    }

    return this.unlockRetryPending()
      ? $localize`:@@vaultUnlockWait:Wait a moment and try again.`
      : $localize`:@@vaultUnlockReady:Try unlocking again.`;
  });
  readonly canInitialize = computed(
    () => this.methodLoaded() && this.objectBackups() && this.backedScope() === 'empty',
  );
  readonly resumingPinSetup = computed(() => this.canInitialize() && this.binding()?.method === 'pin-argon2id');
  readonly canPair = computed(() => this.available() && this.enrolled());
  readonly loading = computed(() => !this.rendered() || this.busy());
  readonly pairingParams = computed(() => {
    const target = this.targetState();

    if (!target) {
      return target;
    }

    const family = this.household || this.privateResource.membership()?.registry.household;

    return { ...vaultAddress(target), sample: 'vault-backup', ...(family && { kind: 'family' }) };
  });
  readonly notice = computed(() => {
    if (this.offlinePersonal && this.privateResource.draftAuthorizationLost()) {
      return vaultMessage('draft-authorization-lost');
    }

    const recovery = this.interactiveBusy() ? '' : (this.privateResource.recovery.status?.notice() ?? '');

    const notice = this.noticeState();

    const ledgerWorkspace = this.personal || this.household;

    if (ledgerWorkspace && notice?.message === vaultMessage('revision-conflict') && this.privateResource.conflict()) {
      return recovery;
    }

    if (!notice?.message) {
      return recovery;
    }

    return notice.withRecovery &&
      [keepAllRecoveryWords(), keepRecoveryWords(), recoveryOutcomeUnknown()].includes(recovery)
      ? `${notice.message} ${recovery}`
      : notice.message;
  });
  readonly returnUnlockNotice = computed(() => {
    if (this.offlinePersonal && this.privateResource.draftAuthorizationLost()) {
      return vaultMessage('draft-authorization-lost');
    }

    return this.noticeState()?.message ?? '';
  });
  readonly pinUnlockError = computed(() => (this.noticeState()?.wrongPin ? (this.noticeState()?.message ?? '') : ''));
  readonly hasDiscoveredHousehold = computed(
    () => this.sameSession() && this.networkAuthorized() && this.discoveredHousehold(),
  );

  readonly waitingForLimit = this.syncStatus.waitingForLimit;
  readonly recoveryWordsAvailable = this.recoveryWords.asReadonly();
  readonly backedSample = true;
  readonly hasAlternate = this.alternate.asReadonly();
  readonly deleting = this.workspaceDirectory.deleting;
  readonly recoveryPin = this.privateResource.recovery.pin;
  readonly bindingLoaded = this.methodLoaded.asReadonly();
  readonly workspaces = this.workspaceDirectory.page;
  readonly discoveryFailure = this.workspaceDirectory.loadFailure.asReadonly();
  readonly householdDiscovering = this.householdDiscovery.asReadonly();
  readonly target = this.targetState.asReadonly();
  readonly pendingPersonalSetup = this.pendingPersonalSetupState.asReadonly();

  canResumePersonal(): boolean {
    return this.workspaceDirectory.canResumePersonal();
  }

  async detectPersonal(verifyDirectory = false): Promise<void> {
    await this.run(
      async (abortSignal) => {
        this.discoveredHousehold.set(false);
        const localOnly = this.offlinePersonal && !this.session.full();
        const policy = this.prefetchPersonalPolicy(localOnly, verifyDirectory);
        const discovery = verifyDirectory
          ? this.discoverPersonal(abortSignal)
          : this.workspaceDirectory.personalTarget(abortSignal, localOnly);
        const target = await discovery;
        // Guided onboarding checks backup availability before provisioning. A setup redirect checks it on entry.
        const existingPolicy = this.discoveredPersonalPolicy(verifyDirectory, target, policy);

        if (existingPolicy) {
          await existingPolicy;
        }

        await this.loadTarget(target, abortSignal, existingPolicy ?? policy);

        await this.redirectToSetup(
          !target && !localOnly,
          abortSignal,
          verifyDirectory ? this.pendingPersonalSetup() : undefined,
        );

        this.methodLoaded.set(this.bindingLoaded() || target === null);
      },
      { propagate: true },
    );
  }

  startPersonalSetup(): Promise<void> {
    return this.run(
      async (abortSignal) => {
        const policy = this.policy.hydrate();
        const profile = await policy;

        this.current(abortSignal);

        if (!profile.objectBackups) {
          throw new VaultError('unavailable');
        }

        const reservation = await this.workspaceDirectory.startSetup(abortSignal, false, 'personal');

        if (reservation) {
          await this.loadTarget({ ...reservation, objectId: personalLedgerObjectId }, abortSignal, policy);
        } else {
          const target = await this.discoverPersonal(abortSignal);

          if (!target) {
            throw new VaultError('unavailable');
          }

          await this.loadTarget(target, abortSignal, policy);
        }
      },
      { propagate: true },
    );
  }

  detectHousehold(setup = false): Promise<void> {
    return this.run((abortSignal) => this.loadHousehold(abortSignal, setup));
  }

  async openPersonal(pin?: Uint8Array): Promise<void> {
    await this.run(
      async (abortSignal) => {
        const supported = pin ? this.showPin() && this.canUnlockPin() : this.canUnlockPasskey();

        if (!this.enrolled() || !this.hasBinding() || !supported) {
          throw new VaultError('unavailable');
        }

        await this.openSelectedVault(abortSignal, false, pin);
      },
      { propagate: true },
    );
  }

  checkSpaceUsage(target: VaultTarget): void {
    if (this.vaultReady() && this.networkAuthorized() && this.privateResource.membership()) {
      void this.spaceNotices.check(target, () => this.privateResource.readSpaceUsage(target));
    }
  }

  saveObject(text: string, expectedRevision: number, authorize: () => void, beforeWrite?: () => void): Promise<void> {
    return this.saveWrites([{ text, expectedRevision }], authorize, undefined, beforeWrite);
  }

  keepChecklistForNavigation(pending: boolean): void {
    this.checklistPending.set(pending);
  }

  saveHouseholdChecklist(text: string, revision: number, authorize: () => void, onQueued: (id: string) => void) {
    return this.saveWrites([{ text, expectedRevision: revision }], authorize, onQueued);
  }

  reconcileHouseholdChecklist(rejectedWriteId?: string): Promise<void> {
    return this.run(
      async (abortSignal) => {
        const target = this.requiredTarget(true);

        await this.trackSync(
          () =>
            rejectedWriteId
              ? this.privateResource.useSynchronized(target, rejectedWriteId)
              : this.synchronize(target, true),
          abortSignal,
          target,
        );

        this.checklistReverification.set(false);
      },
      { propagate: true, checklist: true, afterBackground: true },
    );
  }

  saveObjects(objects: readonly SyncObjectWrite[], authorize: () => void): Promise<void> {
    return this.saveWrites(objects, authorize);
  }

  savePersonalLedger(
    ledger: Ledger,
    expectedRevision: number,
    authorize: () => void,
    beforeWrite?: () => void,
  ): Promise<void> {
    return this.saveWrites({ ledger, expectedRevision }, authorize, undefined, beforeWrite);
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

  async deleteHousehold(): Promise<boolean> {
    const target = this.target();
    let deleted = false;

    if (this.household && target) {
      await this.run(async (abortSignal) => {
        await this.workspaceDirectory.deleteWorkspace(target, abortSignal);

        deleted = true;
      });
    }

    return deleted;
  }

  enrollRecovery(replaceId?: string, options?: { words?: string; coverHouseholds?: (words: string) => Promise<void> }) {
    return this.run(
      async (abortSignal) => {
        const target = this.requiredTarget();
        const method = this.binding()?.method;

        if (options) {
          await this.privateResource.enrollWithMethod(target, method, replaceId, options);
        } else if (replaceId) {
          await this.privateResource.enrollWithMethod(target, method, replaceId);
        } else {
          await this.privateResource.enrollWithMethod(target, method);
        }

        this.current(abortSignal);
      },
      { afterBackground: true },
    );
  }

  enrollPersonalAndHouseholds(
    unlock: (method: WrappingContext['method'], signal: AbortSignal) => Promise<string | null>,
    setUncovered: (uncovered: boolean | null) => void,
  ) {
    return this.enrollRecovery(undefined, {
      coverHouseholds: async (words) => {
        const abortSignal = this.vault.cancellation();

        try {
          const personal = this.requiredTarget();
          const targets = await this.workspaceDirectory.recoveryTargets(abortSignal);
          const households = targets.filter(({ use }) => use === 'household').map(({ target }) => target);

          if (!households.length) {
            setUncovered(null);

            return;
          }

          // The combined setup reports one outcome after the Household step.
          this.privateResource.recovery.status?.notice.set('');

          const uncovered = await this.privateResource.coverHouseholds(
            personal,
            households,
            this.rpId(),
            words,
            unlock,
          );

          setUncovered(uncovered > 0);
        } catch {
          if (!abortSignal.aborted) {
            this.privateResource.recovery.status?.notice.set('');
            setUncovered(true);
          }
        }
      },
    });
  }

  async changeMembership(
    decision: AccessDecision,
    success: string,
    startReviewedChange?: () => boolean,
    onFailure?: (error: unknown) => void,
  ): Promise<boolean> {
    let committed = false;
    const rateLimit = startReviewedChange && vaultRateLimit(this.session.cancellation());

    if (rateLimit?.aborted) {
      return false;
    }

    await this.run(
      async (abortSignal) => {
        if (rateLimit?.aborted) {
          return;
        }

        if (startReviewedChange && !startReviewedChange()) {
          return;
        }

        this.membershipChange = abortSignal;

        try {
          await this.privateResource.changeAccess(this.requiredTarget(), decision);

          committed = true;
          this.noticeState.set({ message: this.privateResource.ready() ? success : vaultMessage('unlock-to-update') });
        } catch (error) {
          if (!onFailure) {
            throw error;
          }

          onFailure(error);
        } finally {
          if (this.membershipChange === abortSignal) {
            this.membershipChange = undefined;
          }
        }
      },
      { afterBackground: Boolean(startReviewedChange), rateLimit },
    );

    return committed;
  }

  canUseCombinedPasskey(): boolean {
    const primary = this.binding();
    const binding = primary?.method === 'passkey-prf' ? primary : this.alternate();
    const view = this.document.defaultView;

    return Boolean(
      view &&
      binding?.method === 'passkey-prf' &&
      binding.use &&
      pendingCombinedCredential(view, binding.ownerId, binding.use, binding) === binding.methodId,
    );
  }

  canUseWaitingPin(): boolean {
    const primary = this.binding();
    const binding = primary?.method === 'pin-argon2id' ? primary : this.alternate();

    return !this.pinUnlockAttempted() && binding?.method === 'pin-argon2id' && this.vault.hasWaitingPin(binding);
  }

  async unlockWaitingPin(returnRequest?: AbortSignal): Promise<void> {
    if (!this.canUseWaitingPin() || this.operationBlocked()) {
      return;
    }

    this.pinUnlockAttempted.set(true);
    const opening = this.run(async (abortSignal) => {
      try {
        await this.openSelectedVault(abortSignal, false, undefined, { returnRequest, waitingPin: true });
      } catch (error) {
        if (!(error instanceof WaitingPinFailed) && !returnRequest?.aborted) {
          throw error;
        }
      }
    });

    this.waitingPinOpening.set(opening);

    try {
      await opening;
    } finally {
      if (this.waitingPinOpening() === opening) {
        this.waitingPinOpening.set(null);

        if (this.vaultReady()) {
          this.clearPinInputs();
          this.pinUnlockAttempted.set(false);
        }
      }
    }
  }

  skipAutomaticPasskey(): boolean {
    const primary = this.binding();
    const binding = primary?.method === 'passkey-prf' ? primary : this.alternate();
    const view = this.document.defaultView;

    return Boolean(view && binding && (combinedPrfUnavailable(view, binding) || useSinglePrf(view, binding)));
  }

  async unlock(initialize = false, quiet = false, returnRequest?: AbortSignal, heldPasskeyOnly = false): Promise<void> {
    if (!initialize && this.unlockRetryPending()) {
      return;
    }

    await this.run(async (abortSignal) => {
      if (!(initialize ? this.canInitialize() : this.enrolled() && this.showPrf())) {
        throw new VaultError('unavailable');
      }

      this.unlockRetryAt.set(null);
      const opening = this.openSelectedVault(abortSignal, initialize, undefined, { returnRequest, heldPasskeyOnly });

      try {
        await opening;
      } catch (error) {
        if (error instanceof VaultUnlockPaused) {
          throw error;
        }

        if (vaultErrorCode(error) === 'passkey-required') {
          this.needsFirstPasskey.set(initialize);
        }

        if (returnRequest) {
          const code = vaultErrorCode(error);

          if (returnRequest.aborted || code === 'cancelled') {
            return;
          }

          const cancellation = AbortSignal.any([abortSignal, returnRequest]);
          let missing = code === 'recovery-required';

          if (code === 'passkey-not-registered') {
            const removed = await this.boundPasskeyRemoved(cancellation);

            missing = removed;
          }

          if (cancellation.aborted) {
            return;
          }

          if (missing) {
            this.missingPasskey.set(true);

            return;
          }
        }

        if (!quiet || returnRequest) {
          throw error;
        }
      }
    });
  }

  clearPinUnlockError(): void {
    if (this.noticeState()?.wrongPin) {
      this.noticeState.set(null);
    }
  }

  async unlockWithPin(initialize = false, returning = false): Promise<void> {
    if (!initialize && this.unlockRetryPending()) {
      return;
    }

    const value = this.pinDraft();
    const confirmation = this.pinConfirmation();

    const waiting = this.waitingPinOpening();

    this.pinUnlockAttempted.set(!initialize);

    if (waiting) {
      const active = this.controller.signal;

      await waiting;

      if (active.aborted || this.vaultReady()) {
        return;
      }
    }

    this.clearPinInputs();

    await this.run(async (cancel) => {
      try {
        this.unlockRetryAt.set(null);

        await openWithVaultPin(this, { value, confirmation, initialize }, (pin) =>
          this.openSelectedVault(cancel, initialize, pin),
        );
      } catch (error) {
        if (!returning) {
          throw error;
        }

        this.reportOperationFailure(error, cancel, 'return');
      }
    });

    if (this.vaultReady()) {
      this.pinUnlockAttempted.set(false);
    }
  }

  finishPinRetirement(consent: RetirementDraftConsent): Promise<void> {
    return this.runSync((target) => this.privateResource.synchronize(target, true, false, consent));
  }

  refreshPersonal(): Promise<void> {
    return this.run(
      async (abortSignal) => {
        if (!this.syncAvailable()) {
          throw new VaultError('unavailable');
        }

        const target = this.requiredTarget();

        await this.trackSync(() => this.synchronize(target, false), abortSignal);
      },
      { propagate: true, afterBackground: true },
    );
  }

  async reviewConflict(memberIds?: readonly string[]) {
    if (!this.syncAvailable()) {
      return undefined;
    }

    return this.privateResource.reviewLedgerCopy(this.requiredTarget(), memberIds);
  }

  reapplyConflict(
    review: NonNullable<Awaited<ReturnType<VaultResource['reviewLedgerCopy']>>>,
    memberIds?: readonly string[],
  ): Promise<void> {
    return this.run(
      (abortSignal) => {
        const target = this.requiredTarget();
        const authorize = () => {
          this.current(abortSignal);

          if (!this.syncAvailable()) {
            throw new VaultError('unavailable');
          }
        };

        authorize();

        return this.trackSync(
          () => this.privateResource.reapplyLedgerCopy(target, review, memberIds, authorize),
          abortSignal,
        );
      },
      { propagate: true },
    );
  }

  discardConflict(): Promise<void> {
    return this.runSync((target) => this.privateResource.useSynchronized(target));
  }

  lock(): void {
    this.checklistReverification.set(false);
    this.unlockRetryAt.set(null);
    this.clearPinInputs();
    this.vault.lockExplicitly();
    this.privateResource.close();
  }

  releaseView(): void {
    this.reset();
  }

  async hasAccountPasskey(cancellation: AbortSignal): Promise<boolean> {
    if (!this.auth) {
      return false;
    }

    const keys = await listVaultPasskeyIds(this.auth, cancellation).catch(() => undefined);

    return Boolean(keys?.credentialIds.length);
  }

  private prefetchPersonalPolicy(localOnly: boolean, verifyDirectory: boolean) {
    const home = this.route.snapshot.routeConfig?.path === 'home';

    if (localOnly || (verifyDirectory && !home)) {
      return undefined;
    }

    // Policy and directory reads share a session and neither consumes the other's result.
    const policy = this.policy.hydrate();

    void policy.catch(() => undefined);

    return policy;
  }

  private discoveredPersonalPolicy(
    verifyDirectory: boolean,
    target: VaultTarget | null,
    policy: ReturnType<VaultProfile['hydrate']> | undefined,
  ) {
    if (verifyDirectory && (target !== null || this.route.snapshot.data['requiresVault'] === true)) {
      return policy ?? this.policy.hydrate();
    }

    return undefined;
  }

  private async boundPasskeyRemoved(cancellation: AbortSignal): Promise<boolean> {
    const primary = this.binding();
    const passkey = primary?.method === 'passkey-prf' ? primary : this.alternate();

    if (!this.auth || passkey?.method !== 'passkey-prf') {
      return false;
    }

    // A failed assertion can also be a network, rate-limit or verification error.
    const directory = await listVaultPasskeyIds(this.auth, cancellation).catch(() => undefined);

    return directory !== undefined && !directory.credentialIds.includes(passkey.methodId);
  }

  private readonly rpId = () => (this.offlinePersonal ? this.policy.rpId() : (this.policy.current()?.rpId ?? ''));

  private readonly checkBackup = () => {
    this.syncStatus.refreshNetworkState();
    this.watchCursor.set(this.canSync() ? 0 : null);
  };

  private saveWrites(
    objects:
      | readonly (Omit<SyncObjectWrite, 'objectId'> & { objectId?: string })[]
      | { ledger: Ledger; expectedRevision: number },
    authorize: () => void,
    checklistQueued?: (id: string) => void,
    beforeWrite?: () => void,
  ): Promise<void> {
    return this.run(
      async (abortSignal) => {
        const target = this.requiredTarget(true);

        if (!this.writableObject()) {
          if (this.privateResource.pending() && !this.privateResource.conflict()) {
            throw new PendingUploadError();
          }

          throw new VaultError(this.privateResource.conflict() ? 'revision-conflict' : 'unavailable');
        }

        const current = () => {
          this.current(abortSignal);

          if (this.household && !this.networkAuthorized()) {
            throw new VaultError('unavailable');
          }

          authorize();
        };

        this.syncStatus.setWriting(this.syncAvailable());
        const hadPending = this.privateResource.pending();

        try {
          const saved = await this.enqueueWrites(target, objects, current, checklistQueued, beforeWrite);

          if (saved === 'synchronized') {
            this.checkSpaceUsage(target);
            this.syncStatus.show('synced');

            return;
          }

          if (!this.syncAvailable() && !this.checklistOperation) {
            return;
          }

          await this.trackSync(() => this.privateResource.synchronize(target), abortSignal);

          if (this.privateResource.synchronized()) {
            this.checkSpaceUsage(target);
          }
        } catch (error) {
          const expectedRevision = 'ledger' in objects ? objects.expectedRevision : undefined;

          this.handleWriteFailure(error, target, hadPending, expectedRevision);
        } finally {
          if (this.activeOperation(abortSignal)) {
            this.syncStatus.setWriting(false);
          }
        }
      },
      { propagate: true, afterBackground: true, checklist: Boolean(checklistQueued) },
    );
  }

  private handleWriteFailure(
    error: unknown,
    target: VaultTarget,
    hadPending: boolean,
    expectedRevision: number | undefined,
  ): void {
    if (error instanceof HouseholdSaveDeferred) {
      if (this.privateResource.pending()) {
        this.syncStatus.show('retry', this.checkBackup);
      }

      throw error;
    }

    const unwrittenPersonal =
      expectedRevision !== undefined && this.privateResource.object()?.revision === expectedRevision;

    if (this.keepPendingWrite(error, unwrittenPersonal)) {
      return;
    }

    const failure = isSyncConflict(error) ? new VaultError('revision-conflict') : error;

    if (!hadPending && this.privateResource.pending()) {
      throw new VaultSyncFailure(target, failure);
    }

    throw failure;
  }

  private keepPendingWrite(error: unknown, unwrittenPersonal: boolean): boolean {
    if (!isTransientVaultFailure(error)) {
      return false;
    }

    return Boolean(this.privateResource.volatileWrite?.()) || (error.status === 0 && !unwrittenPersonal);
  }

  private async enqueueWrites(
    target: VaultTarget,
    objects:
      | readonly (Omit<SyncObjectWrite, 'objectId'> & { objectId?: string })[]
      | { ledger: Ledger; expectedRevision: number },
    authorize: () => void,
    checklistQueued?: (id: string) => void,
    beforeWrite?: () => void,
  ) {
    if ('ledger' in objects) {
      return this.privateResource.savePersonalLedger(target, objects.ledger, objects.expectedRevision, authorize, {
        online: this.syncAvailable(),
        beforeWrite,
      });
    }

    const [object] = objects;

    if (objects.length === 1 && (object.objectId === undefined || object.objectId === target.objectId)) {
      return this.privateResource.save(target, object.text, object.expectedRevision, authorize, {
        editDraft: !this.networkAuthorized(),
        onQueued: checklistQueued,
        beforeWrite,
      });
    }

    if (!this.networkAuthorized() || !this.syncAvailable()) {
      throw new VaultError('unavailable');
    }

    return this.privateResource.saveObjects(
      target,
      objects.map((entry) => ({ ...entry, objectId: entry.objectId ?? target.objectId })),
      authorize,
    );
  }

  private clearPinInputs(): void {
    this.pinDraft.set('');
    this.pinConfirmation.set('');
  }

  private async openSelectedVault(
    abortSignal: AbortSignal,
    initialize: boolean,
    pin?: Uint8Array,
    {
      returnRequest,
      heldPasskeyOnly,
      waitingPin,
    }: {
      returnRequest?: AbortSignal;
      heldPasskeyOnly?: boolean;
      waitingPin?: boolean;
    } = {},
  ) {
    const pinUnlock = Boolean(pin ?? waitingPin);
    const openingHome = !this.background && this.route.snapshot.routeConfig?.path === 'home';
    const deferServer = !initialize && !this.syncAvailable() && this.canUnlockLocally(pinUnlock && this.retainedPin());
    const target = this.requiredTarget(deferServer);
    const sharedOpening = this.sharedHouseholdBinding(heldPasskeyOnly, waitingPin);

    const open = () =>
      openVaultBinding({
        resource: this.privateResource,
        target,
        rpId: this.rpId(),
        initialize,
        backed: true,
        deferServer,
        pin,
        returnRequest,
        heldPasskeyOnly,
        waitingPin,
        sharedOpening,
        opened: initialize ? undefined : () => this.preparePeerPin(target, pin),
        localGesture: !this.background && !initialize && !pinUnlock && !this.vaultView.afterHouseholdPairing(),
        accepted: openingHome && !initialize ? () => this.beginHomeUnlock() : undefined,
        refresh: () => this.loadBinding(target, abortSignal, deferServer, !initialize),
        current: () => {
          returnRequest?.throwIfAborted();
          this.current(abortSignal);
        },
        unsupportedPrf: () => this.capabilities.unavailable(),
      });

    if (initialize) {
      this.preparingVault.set(true);
    }

    try {
      await (this.household && !initialize ? this.trackSync(open, abortSignal) : open());
    } catch (error) {
      if (openingHome) {
        this.homeOpening.finishAtUnlock();
      }

      throw error;
    } finally {
      if (initialize) {
        this.preparingVault.set(false);
      }
    }

    if (deferServer) {
      this.checkBackup();
    }
  }

  private sharedHouseholdBinding(heldPasskeyOnly?: boolean, waitingPin?: boolean) {
    const primary = this.binding();

    if (!this.background || !primary || !(Boolean(heldPasskeyOnly) || Boolean(waitingPin))) {
      return;
    }

    const method = waitingPin ? 'pin-argon2id' : 'passkey-prf';
    const selected = primary.method === method ? primary : this.alternate();

    return selected?.method === method ? { primary, method: selected } : undefined;
  }

  private preparePeerPin(target: VaultTarget, original: Uint8Array | undefined) {
    const source = this.binding();

    if (!original || !source || !this.vaultReady() || !this.networkAuthorized()) {
      return;
    }

    const directory = this.workspaceDirectory;
    const household = this.household;
    const peer = (abort: AbortSignal) => directory.pinPeerKey(target, household, abort);
    const prepare = this.vault.prepareWaitingPin(source, original, peer);

    if (!prepare) {
      return;
    }

    if (this.destroyRef.destroyed) {
      void prepare();
    } else {
      this.peerPinAfterRender.set(prepare);
    }
  }

  private startPeerPin(): void {
    const prepare = this.peerPinAfterRender();

    this.peerPinAfterRender.set(null);
    void prepare?.();
  }

  private beginHomeUnlock(): void {
    if (this.homeOpening.pending()) {
      return;
    }

    this.homeOpening.begin();
    this.homeOpening.watch(AbortSignal.any([this.session.cancellation(), this.vault.cancellation()]));
    this.homeOpening.watchLock(this.session.user()?.id);
  }

  private runSync(operation: (target: VaultTarget) => Promise<void>, background = false): Promise<void> {
    const request = this.run(
      (abortSignal) => {
        const target = this.requiredTarget();

        return this.trackSync(() => operation(target), abortSignal, background ? target : undefined);
      },
      { background },
    );

    if (background) {
      this.reconciling = request;
    }

    return request;
  }

  private async synchronize(target: VaultTarget, flush: boolean): Promise<void> {
    const confirmingWrite = flush && this.privateResource.pending();

    try {
      await this.privateResource.synchronize(target, flush);

      if (confirmingWrite && this.privateResource.synchronized()) {
        this.checkSpaceUsage(target);
      }
    } catch (error) {
      throw new VaultSyncFailure(target, error);
    }
  }

  private trackSync(work: () => Promise<void>, abortSignal: AbortSignal, noticeTarget?: VaultTarget): Promise<void> {
    return this.syncStatus.track(work, {
      current: () => {
        // An authorized Personal view still owns its sync result while the router resolves a possible departure.
        if (
          this.personal &&
          this.activeOperation(abortSignal) &&
          this.authorized() &&
          this.networkAuthorized() &&
          this.vaultReady()
        ) {
          return;
        }

        this.current(abortSignal);
      },
      ready: this.privateResource.ready,
      synchronized: this.privateResource.synchronized,
      conflict: this.privateResource.conflict,
      retry: this.checkBackup,
      onSynchronized: () => {
        if (
          noticeTarget &&
          this.target() === noticeTarget &&
          this.noticeState()?.syncPath === vaultPrivatePath(noticeTarget) &&
          !this.privateResource.pending() &&
          !this.privateResource.conflict()
        ) {
          this.noticeState.set(null);
        }
      },
    });
  }

  private requiredTarget(allowLocal = false) {
    const target = this.target();

    const checklist = this.checklistOperation && this.authorized();

    if (!target || !(this.available() || checklist || (allowLocal && this.canUnlockLocally(this.retainedPin())))) {
      throw new VaultError('unavailable');
    }

    return target;
  }

  private async loadBinding(
    target: VaultTarget,
    abortSignal: AbortSignal,
    localOnly = false,
    pauseUnlock = false,
  ): Promise<void> {
    const { state, alternate } = await readVaultBinding({
      vault: this.vault,
      directory: this.workspaceDirectory,
      target,
      abortSignal,
      localOnly,
      pauseUnlock,
      backed: true,
      current: () => this.current(abortSignal),
    });

    if (state?.binding) {
      this.vault.recheckWaiting(state.binding, alternate);
    }

    if (this.ownerId) {
      this.privateResource.recovery.status?.resume(vaultPrivatePath(target), this.ownerId);
    }

    this.alternate.set(alternate);
    this.binding.set(state?.binding ?? null);
    this.recoveryWords.set(state?.phase === 'enrolled' ? state.recoveryWordsAvailable : undefined);
    this.backedScope.set(state?.phase ?? 'unknown');
    this.methodLoaded.set(Boolean(state));
  }

  private sameSession(): boolean {
    const owner = localVaultOwner(this.session, this.offlinePersonal);

    return Boolean(owner && owner === this.ownerId && this.session.operationVersion() === this.version);
  }

  private canUnlockLocally(retainedPin: boolean): boolean {
    if (this.household) {
      return false;
    }

    const retainedPersonal =
      this.offlinePersonal && this.hasBinding() && this.enrolled() && (!this.session.full() || !this.policy.current());

    return !this.navigation.active() && this.sameSession() && (retainedPin || retainedPersonal);
  }

  private current(abortSignal: AbortSignal): void {
    const stale = abortSignal.aborted || abortSignal !== this.controller.signal;

    if (stale || this.interruptedOperation() || !this.sameSession()) {
      throw new VaultError('stale-operation');
    }
  }

  private interruptedOperation(): boolean {
    const keepsHouseholdOperation = this.household && this.keepingWorkspaceView() && this.authorized();
    const changingView =
      !this.personal &&
      (this.navigationSignal?.aborted === true || this.navigationSignal !== this.navigation.context().cancellation);
    // Personal owns its opening operation above the topic outlet, even before it can reuse a verified view.
    const keepsPersonalOperation =
      this.offlinePersonal && (this.keepingWorkspaceView() || this.vaultView.continuesWorkspace());
    const navigatingAway = this.navigation.active() && !keepsPersonalOperation;

    return !keepsHouseholdOperation && !this.checklistOperation && (changingView || navigatingAway);
  }

  private reset(preserveTarget = false): void {
    this.controller.abort();
    this.controller = new AbortController();
    this.reconciling = undefined;

    if (preserveTarget) {
      return;
    }

    this.checklistReverification.set(false);
    this.noticeState.set(null);
    this.householdDiscovery.set(true);

    this.privateResource.close();
    this.vault.release();
    this.binding.set(null);
    this.recoveryWords.set(undefined);
    this.alternate.set(undefined);
    this.missingPasskey.set(false);
    this.needsFirstPasskey.set(false);
    this.methodLoaded.set(false);
    this.backedScope.set('unknown');
    this.workspaceDirectory.reset();
    this.policy.reset();
    this.targetState.set(null);
    this.defaultHousehold = undefined;
    this.pendingPersonalSetupState.set(false);
    this.discoveredHousehold.set(false);
    this.unlockRetryAt.set(null);
    this.pinUnlockAttempted.set(false);
    this.waitingPinOpening.set(null);
    this.clearPinInputs();
    this.pinSetupSelected.set(false);
    this.recoveryPin.set('');
    this.deleting.set(null);
    this.busyState.set(null);

    this.watchCursor.set(null);
    this.syncStatus.reset();
  }

  private operationBlocked(follow?: Promise<void>, checklist?: boolean): boolean {
    return (this.busy() && !follow) || (this.navigation.active() && !(checklist && this.leavingChecklist()));
  }

  private async run(
    work: (signal: AbortSignal) => Promise<void>,
    {
      background,
      propagate,
      afterBackground,
      rateLimit,
      checklist,
    }: {
      background?: boolean;
      propagate?: boolean;
      afterBackground?: boolean;
      rateLimit?: AbortSignal;
      checklist?: boolean;
    } = {},
  ): Promise<void> {
    const follow = afterBackground && this.busyState() === 'background' ? this.reconciling : undefined;

    if (this.operationBlocked(follow, checklist)) {
      if (propagate) {
        throw new VaultError('unavailable');
      }

      return;
    }

    const abortSignal = this.controller.signal;

    const kind = background ? 'background' : 'interactive';

    this.busyState.set(kind);
    this.checklistOperation = Boolean(checklist);

    try {
      if (follow) {
        const completed = await this.waitForReconciliation(follow, abortSignal, rateLimit);

        if (!completed) {
          return;
        }
      }

      this.prepareOperation(abortSignal, kind);

      await work(abortSignal);
    } catch (error) {
      this.reportOperationFailure(error, abortSignal);

      if (propagate) {
        throw error instanceof VaultSyncFailure ? error.cause : error;
      }
    } finally {
      if (checklist) {
        this.checklistOperation = false;
      }

      this.finishOperation(abortSignal, kind);
    }
  }

  private async waitForReconciliation(
    follow: Promise<void>,
    abortSignal: AbortSignal,
    rateLimit?: AbortSignal,
  ): Promise<boolean> {
    if (!rateLimit) {
      await follow;

      return true;
    }

    const waiting = AbortSignal.any([abortSignal, rateLimit]);

    if (!waiting.aborted) {
      await firstValueFrom(from(follow).pipe(takeUntil(fromEvent(waiting, 'abort'))), { defaultValue: undefined });
    }

    // The rejected decision gives up its reservation. The live sync still owns the vault.
    if (waiting.aborted && this.activeOperation(abortSignal) && this.reconciling === follow) {
      this.busyState.set('background');
    }

    return !waiting.aborted;
  }

  private prepareOperation(abortSignal: AbortSignal, kind: 'interactive' | 'background'): void {
    this.current(abortSignal);

    if (kind !== 'interactive') {
      return;
    }

    this.noticeState.set(null);
    this.privateResource.recovery.status?.notice.set('');
  }

  private reportOperationFailure(failure: unknown, abortSignal: AbortSignal, operation?: 'return'): void {
    const syncFailure = failure instanceof VaultSyncFailure ? failure : undefined;
    const error = syncFailure ? syncFailure.cause : failure;

    if (this.personal && operation !== 'return' && error instanceof VaultError && error.code === 'pin-retry') {
      return;
    }

    if (
      !this.activeOperation(abortSignal) ||
      error instanceof PendingUploadError ||
      error instanceof HouseholdSaveDeferred ||
      error instanceof DeferredRecoveryRequired
    ) {
      return;
    }

    if (error instanceof VaultUnlockPaused) {
      this.privateResource.lockScope();
      this.unlockRetryAt.set(error.retryAt);

      return;
    }

    this.noticeState.set({
      message: vaultWorkspaceNotice(error, true, this.privateResource.pending(), this.binding()?.method),
      withRecovery: vaultErrorCode(error) !== 'recovery_replace_interrupted',
      wrongPin: vaultErrorCode(error) === 'pin-retry',
      syncPath: syncFailure && vaultPrivatePath(syncFailure.target),
    });
  }

  private finishOperation(abortSignal: AbortSignal, kind: 'interactive' | 'background'): void {
    if (!this.activeOperation(abortSignal)) {
      return;
    }

    if (kind === 'background') {
      this.reconciling = undefined;
    }

    if (this.busyState() === kind) {
      this.busyState.set(null);
    }
  }

  private activeOperation(abortSignal: AbortSignal): boolean {
    return !abortSignal.aborted && abortSignal === this.controller.signal;
  }

  private async loadHousehold(abortSignal: AbortSignal, setup = false): Promise<void> {
    if (!this.household || !this.networkAuthorized()) {
      throw new VaultError('unavailable');
    }

    const policy = this.policy.hydrate();
    const params = this.params();
    const selected =
      !this.background && params.has('tenantId')
        ? scopeSchema.parse({ tenantId: params.get('tenantId'), scopeId: params.get('scopeId') })
        : undefined;
    const { target, hasPersonal, isDefault } = await this.workspaceDirectory
      .householdTarget(abortSignal, setup, selected)
      .catch((error: unknown) => {
        this.current(abortSignal);

        if (
          vaultErrorCode(error) === 'scope_access_denied' ||
          (error instanceof HttpErrorResponse && error.status === 403)
        ) {
          void this.vault.pendingHousehold(null);
        }

        throw error;
      });

    this.current(abortSignal);
    this.defaultHousehold = isDefault ? (target ?? undefined) : undefined;

    await this.loadTarget(target, abortSignal, policy);

    if (!this.background) {
      await this.redirectToSetup(!target && !hasPersonal && !setup, abortSignal);
    }

    this.methodLoaded.set(this.bindingLoaded() || target === null);
  }

  private async redirectToSetup(
    missingVault: boolean,
    abortSignal: AbortSignal,
    pendingSetup?: boolean,
  ): Promise<void> {
    if (!missingVault || !this.rendered() || !this.networkAuthorized()) {
      return;
    }

    this.current(abortSignal);

    await this.vaultView.redirectToSetup(pendingSetup);
  }

  private async loadTarget(target: VaultTarget | null, abortSignal: AbortSignal, policy?: Promise<unknown>) {
    this.current(abortSignal);
    this.targetState.set(target);

    if (target) {
      await this.loadBinding(target, abortSignal, true);
    }

    if (policy && (this.household || !this.retainedPin())) {
      await policy;

      this.current(abortSignal);
    }

    if (!target) {
      if (this.household) {
        void this.vault.pendingHousehold(null);
      }

      return;
    }

    if (!this.bindingLoaded() && policy) {
      await this.loadBinding(target, abortSignal);
    }

    const binding = this.binding();

    if (this.household) {
      const opening = this.vault.pendingHousehold(binding && this.enrolled() ? target : null);

      if (opening) {
        await firstValueFrom(from(opening).pipe(takeUntil(fromEvent(abortSignal, 'abort'))), {
          defaultValue: false,
        });

        this.current(abortSignal);
      }
    }

    if (binding && this.enrolled()) {
      await this.resumeTarget(target, binding, abortSignal);
    }
  }

  private async discoverPersonal(abortSignal: AbortSignal): Promise<VaultTarget | null> {
    const redirected = this.vaultView.takeSetupDiscovery();
    const { target, pendingSetup, hasHousehold } = await (this.networkAuthorized() && redirected
      ? { ...redirected, hasHousehold: false }
      : this.workspaceDirectory.discoverPersonal(abortSignal));

    this.current(abortSignal);
    this.pendingPersonalSetupState.set(pendingSetup);
    this.discoveredHousehold.set(hasHousehold);

    if (!redirected && !hasHousehold) {
      void this.vault.pendingHousehold(null);
    }

    return target;
  }

  private async resumeTarget(target: VaultTarget, binding: WrappingContext, abortSignal: AbortSignal): Promise<void> {
    const deferServer = !this.available();
    const warm = this.vault.canResume(binding);
    const resume = async () => {
      await this.privateResource.resume(target, binding, this.rpId(), deferServer);

      if (!warm || !this.household || deferServer || !this.vaultReady()) {
        return;
      }

      // Membership verification alone does not reconcile a newly opened Household writer.
      this.current(abortSignal);

      await this.synchronize(target, false);
    };

    const tracked = warm && (!deferServer || this.household || this.personal);

    await (tracked ? this.trackSync(resume, abortSignal) : resume());

    this.current(abortSignal);

    if (deferServer) {
      this.checkBackup();
    }
  }

  private async settingsTarget(params: ParamMap, abortSignal: AbortSignal): Promise<VaultTarget | null> {
    const child = this.route.firstChild?.snapshot;
    const section = child?.data['vaultSection'];

    if (section === 'delete') {
      return null;
    }

    const settings = section === 'devices' || section === 'words';
    const selected = settings ? vaultFragmentTarget(child?.fragment ?? null) : null;
    const target = readVaultTarget(params) ?? selected;
    const openPersonal = ['personal', 'combined'].includes(params.get('open') ?? '');

    if (target) {
      return this.workspaceDirectory.resolveTarget(target, abortSignal);
    }

    if (settings || child?.data['vaultUnlock'] === true || openPersonal) {
      return this.workspaceDirectory.personalTarget(abortSignal);
    }

    return null;
  }

  private readonly enableUnlockRetry = effect((onCleanup) => {
    const retryAt = this.unlockRetryAt();

    if (typeof retryAt !== 'number') {
      return;
    }

    const timer = setTimeout(
      () => {
        this.unlockRetryAt.update((current) => (current === retryAt ? 'ready' : current));
      },
      Math.max(0, retryAt - Date.now()),
    );

    onCleanup(() => clearTimeout(timer));
  });

  private readonly clearSessionState = effect(() => {
    this.session.operationVersion();
    const ready = this.vaultReady();

    if (ready) {
      this.syncStatus.setPending(this.privateResource.pending() && !this.privateResource.conflict());
    } else {
      if (!this.awaitingHouseholdVerification()) {
        this.syncStatus.reset();
      }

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

  private readonly lockHouseholdOffline = effect(() => {
    if (!this.household || this.syncStatus.networkOnline() || !this.privateResource.ready()) {
      return;
    }

    if (this.checklistScreen() && this.sameSession() && this.privateResource.membership()) {
      this.checklistReverification.set(true);
    } else {
      untracked(() => {
        this.unlockRetryAt.set(null);
        this.clearPinInputs();
        this.privateResource.lockScope();
      });
    }
  });

  private readonly resumePersonalBackup = effect(() => {
    if (!this.offlinePersonal) {
      return;
    }

    const offline = Boolean(this.session.offlineOwnerId?.());
    const authorized = this.session.full() && this.sameSession();

    untracked(() => this.policy.resumeBackup(offline, authorized, this.checkBackup));
  });

  private readonly keepPersonalView = effect((onCleanup) => {
    if (!this.personal || !this.offlinePersonal) {
      return;
    }

    const { cancellation } = this.navigation.context();
    const accept = () => {
      if (this.target() && this.vaultView.changesWorkspaceTarget()) {
        this.reset(true);
        this.busyState.set(null);
        this.privateResource.lockScope();

        return;
      }

      const eligible = this.vaultReady() && this.sameSession() && (!this.session.full() || this.authorized());
      const writerReady = this.privateResource.verifiedCursor() !== null && Boolean(this.privateResource.membership());

      this.vaultView.acceptView(this.target(), eligible, writerReady);
    };

    cancellation.addEventListener('abort', accept, { once: true });
    onCleanup(() => cancellation.removeEventListener('abort', accept));
  });

  private readonly watchBackedVault = effect((onCleanup) => {
    const target = this.target();

    if (!target || !this.watchingAvailable() || this.watchEpoch() === null || !this.vaultReady()) {
      return;
    }

    onCleanup(watchBackedVault(this.realtime, this.privateResource, target, this.watchCursor, this.checkBackup));
  });

  private readonly syncOnRotationHint = effect(() => {
    if (!this.waitingForRotation()) {
      return;
    }

    // The scope socket rejects subscriptions during rotation; the account socket can still wake reconciliation.
    this.realtime?.vaultPairingChanges();
    untracked(this.checkBackup);
  });

  private readonly retryVolatileWrite = effect((onCleanup) => {
    if (
      !this.syncAvailable() ||
      !this.canSync() ||
      this.busy() ||
      this.privateResource.conflict() ||
      this.privateResource.volatileRetryBlocked?.() ||
      !this.privateResource.volatileWrite?.()
    ) {
      return;
    }

    const timer = setTimeout(this.checkBackup, 3_000);

    onCleanup(() => clearTimeout(timer));
  });

  private readonly syncOnVaultHint = effect(() => {
    // A sync queued during local unlock follows the workspace to the vault view.
    this.navigation.context();
    const hint = this.watchCursor();
    const cursor = this.privateResource.verifiedCursor();
    const onUnlockPage = !this.personal && this.route.firstChild?.snapshot.data['vaultUnlock'] === true;
    const syncBlocked = this.busy() || this.privateResource.conflict() || this.privateResource.volatileRetryBlocked?.();
    const backupCheck = hint === 0;

    if (
      hint !== null &&
      this.syncAvailable() &&
      this.canSync() &&
      !onUnlockPage &&
      !syncBlocked &&
      (backupCheck || !this.privateResource.pending())
    ) {
      untracked(() => {
        this.watchCursor.set(null);

        if (backupCheck || cursor === null || hint > cursor) {
          void this.runSync((target) => this.synchronize(target, this.privateResource.pending()), true);
        }
      });
    }
  });

  private readonly routeChanged = effect((onCleanup) => {
    if (this.personal) {
      return;
    }

    const context = this.navigation.context();

    if (this.background) {
      this.navigationSignal = context.cancellation;
      const cancel = () => this.reset();

      context.cancellation.addEventListener('abort', cancel, { once: true });
      onCleanup(() => context.cancellation.removeEventListener('abort', cancel));

      return;
    }

    const params = this.params();
    const rendered = this.rendered();
    const navigating = this.navigation.active();

    untracked(() => {
      if (navigating && this.leavingChecklist()) {
        return;
      }

      const canKeepTarget = () => (this.household ? this.authorized() : this.sameSession());
      const reuseOpenVault = this.vaultView.preservesTarget(context.id) && canKeepTarget();

      if (!reuseOpenVault) {
        this.reset();
      }

      this.navigationSignal = context.cancellation;
      const cancel = () => {
        if (this.leavingChecklist()) {
          return;
        }

        const busy = this.busy();
        const continuesHousehold = this.household && this.vaultView.continuesWorkspace(this.defaultHousehold);
        const background = this.busyState() === 'background';
        const keepsUpdate = continuesHousehold && (background || this.membershipChange === this.controller.signal);
        const eligible = canKeepTarget() && (!busy || keepsUpdate);
        const reconciled = !busy && this.privateResource.synchronized();
        const writerReady = this.household && (background || reconciled) && Boolean(this.canWriteObject());
        const editorReady = writerReady || this.pendingHouseholdUpload();
        const accepted = this.vaultView.acceptView(this.target(), eligible, editorReady, this.defaultHousehold);

        // Keep reconciliation across editors as well. A pending rotation receipt still only follows read screens.
        if (accepted && keepsUpdate) {
          return;
        }

        this.reset(accepted);
      };

      context.cancellation.addEventListener('abort', cancel, { once: true });
      onCleanup(() => context.cancellation.removeEventListener('abort', cancel));

      if (!rendered || navigating || context.cancellation.aborted || reuseOpenVault) {
        return;
      }

      void this.run(async (abortSignal) => {
        if (this.household) {
          try {
            await this.loadHousehold(abortSignal);
          } finally {
            if (this.activeOperation(abortSignal)) {
              this.householdDiscovery.set(false);
            }
          }

          return;
        }

        const target = await this.settingsTarget(params, abortSignal);
        const policy = this.policy.hydrate();
        const directory = target ? undefined : this.workspaceDirectory.load(abortSignal);

        await Promise.all([this.loadTarget(target, abortSignal, policy), directory]);
      });
    });
  });

  private readonly initialize = afterNextRender(() => this.rendered.set(true));

  private readonly derivePinAfterRender = afterRenderEffect(() => {
    const prepare = this.peerPinAfterRender();

    if (prepare) {
      untracked(() => this.startPeerPin());
    }
  });
}
