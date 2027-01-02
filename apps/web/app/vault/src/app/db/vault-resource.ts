/* eslint-disable max-lines -- The resource owns vault opening, replica synchronization, and cleanup. */
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';
import {
  diffPersonalLedger,
  emptyLedger,
  LedgerBlockRevisionConflict,
  LedgerStorageLimit,
  parseLedger,
  splitPersonalLedger,
  ledgerWriteCapacity,
  type Ledger,
} from '@nive/finance';
import {
  householdLedgerObjectId,
  householdLedgerText,
  requireLegacyHouseholdText,
  requireLegacyHouseholdWriteText,
  requireWritableHousehold,
  diffHouseholdLedger,
  reuseStagedHouseholdBlocks,
  HouseholdStorageLimit,
  type HouseholdLedger,
} from '@nive/household';
import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute } from '@angular/router';
import { DestroyRef, InjectionToken, Service, computed, effect, inject, signal } from '@angular/core';
import {
  type SyncReplica,
  deviceCustodyContext,
  replicaId,
  prepareSyncWrites,
  type DeviceCustody,
  type SyncObjectWrite,
} from '@visomi-stack/web-frontend-db';
import {
  VaultError,
  keyDomainId,
  syncWriteMembers,
  syncNonceBudgetExhausted,
  wrappingAad,
  type DataEnvelope,
  type VaultPasskeyUse,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Session, localVaultOwner } from '@nive/web-angular/auth/session/session';
import { DocumentWork } from '@nive/web-angular/shared/document-work';

import { DatabaseHttp } from '../shared/db/http';
import { ClientDatabase } from '../shared/db/database';
import { vaultErrorCode } from '../shared/vault/vault-messages';
import { VaultSession } from '../shared/vault/vault-session';
import { openLocalVault, openVaultDevice } from '../shared/vault/local-unlock';
import { VaultUnlockPaused, isTransientVaultFailure } from '../shared/db/vault-retry';

import {
  HouseholdSaveDeferred,
  personalLedgerObjectId,
  rosterSchema,
  vaultLocalKey,
  vaultPrivatePath,
} from './vault-contracts';
import type { VaultObject, VaultTarget } from './vault-contracts';
import { rememberRevokedDevice, rollbackVaultDenial } from './vault-workspace-product';
import {
  vaultReplica,
  pullVaultPages,
  prepareSyncWrite,
  watchBackup,
  synchronizeVaultReplica,
  acceptSynchronizedReplica,
  batchOutcomeUnknown,
  openReplicaObject,
  sameReplicaObject,
  readLocalObject,
  finishLocalOpen,
  type OpenMode,
  type VaultWriteConflict,
} from './vault-transport';
import {
  openPersonalLedgerBlocks,
  planPersonalLedgerBatches,
  preparePersonalBatch,
  preparePersonalLedgerBatches,
  type VerifiedPersonalBlocks,
} from './personal-ledger-replica';
import { openHouseholdObject } from './household-ledger-replica';
import { readPersonalActivity, readSyncActivityPage, type ActivityCheckpoint } from './personal-activity';
import { readVaultSpaceUsage } from './vault-space-usage-request';
import { isSyncConflict } from './vault-sync-conflict';
import {
  currentLedger,
  LedgerCopyStorage,
  personalLedgerCopy,
  readHouseholdCopy,
  type LedgerCopy,
} from './kept-ledger-copy';
import { hasNewImportReceipt, isPersonal, reviewKeptLedger, type KeptChange } from './kept-ledger-changes';
import { removeOrphanedReviewCopies } from './kept-change-storage';
import { PersonalVaultDraft } from './personal-vault-draft';
import { resumePinRetirement, type PinRetirementDeferral, type RetirementDraftConsent } from './vault-pin-retirement';
import { ExampleRecoverySetup } from './example-recovery-setup';
import { DeferredRecovery, DeferredRecoveryRequired } from './deferred-recovery';
import { initializeVault, pinInitializedVault } from './vault-enrollment';
import {
  installScopeHistory,
  personalMembership,
  readVaultMembership,
  refreshWhileOnline,
  updateVaultMembership,
  wasBudgetRotated,
  type AccessDecision,
  type CheckedMembership,
  type VaultRoster,
  type VaultAccessView,
} from './example-membership';

export type { VaultTarget } from './vault-contracts';
export const householdVaultScope = new InjectionToken<boolean>('Household vault scope');
export const vaultWorkspaceUse = new InjectionToken<VaultPasskeyUse>('Vault workspace PRF use');

export class PendingUploadError extends Error {
  constructor() {
    super('pending_upload');
  }
}

type RestoreOptions = Pick<
  Parameters<typeof openLocalVault>[0],
  | 'pin'
  | 'ownerId'
  | 'allowPasskey'
  | 'method'
  | 'accepted'
  | 'localGesture'
  | 'heldPasskeyOnly'
  | 'waitingPin'
  | 'waitingPasskey'
> & {
  abortSignal: AbortSignal;
  returnRequest?: AbortSignal;
};
type UnlockOptions = {
  heldPasskeyOnly?: boolean;
  mode?: OpenMode;
  method?: WrappingContext['method'];
  deferred?: boolean;
  returnRequest?: AbortSignal;
  accepted?: () => void;
  localGesture?: boolean;
  waitingPin?: boolean;
  sharedOpening?: { primary: WrappingContext; method: WrappingContext };
};

const personalMembershipFreshFor = 10_000;

type WriteFeedback = { onQueued?: (id: string) => void; beforeWrite?: () => void };

/** Vault consumer of the common protocol. The manifest is fixed in code. */
@Service({ autoProvided: false })
export class VaultResource {
  private readonly api = inject(DatabaseHttp);
  private readonly auth = inject(AuthHttp);
  private readonly database = inject(ClientDatabase);
  private readonly session = inject(Session);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly documentWork = inject(DocumentWork);
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly use = inject(vaultWorkspaceUse);

  private readonly objectState = signal<VaultObject | null>(null);
  private readonly householdReadFailure = signal<unknown>(null);
  private readonly pendingState = signal(false);
  private readonly synchronizedState = signal(false);
  private readonly draftAuthorizationLostState = signal(false);
  private readonly conflictState = signal<VaultWriteConflict | null>(null);
  private readonly ledgerCopy = signal<LedgerCopy | undefined>(undefined);
  private readonly pinRetirementState = signal<PinRetirementDeferral | null>(null);
  private readonly verifiedCursorState = signal<number | null>(null);
  private readonly membershipState = signal<VaultAccessView | null>(null);
  private readonly verifyingUnlock = signal(false);
  private readonly generationUpdateState = signal(false);

  private readonly offlinePersonal = this.route?.snapshot.data['offlinePersonal'] === true;
  private readonly vaultOwner = computed(() => localVaultOwner(this.session, this.offlinePersonal));

  private readonly onlineHousehold = this.use === 'household';
  private readonly backupPage = this.route?.snapshot.data['backedSample'] === true;
  private readonly deferral = new DeferredRecovery(this.api, () => this.document.defaultView?.localStorage);

  readonly vault = inject(VaultSession);

  private readonly cleanup = this.destroyRef.onDestroy(() => {
    this.close();
    this.vault.release();
  });

  private storage: IndexedDbReplicaStorage | undefined;
  private localDraftId: string | undefined;
  private replica: SyncReplica | undefined;
  private custody: DeviceCustody | undefined;
  private binding: WrappingContext | undefined;
  private controller = new AbortController();
  private target: VaultTarget | undefined;
  private personalRead: { signal: AbortSignal; binding: WrappingContext; blocks?: VerifiedPersonalBlocks } | undefined;
  private version = 0;
  private openingRegistry: VaultRoster | undefined;

  readonly ready = computed(() => this.vault.ready() && !this.generationUpdateState() && !this.verifyingUnlock());
  readonly object = computed(() => (this.ready() ? this.objectState() : null));
  readonly keptLedgerCopy = computed(() => {
    const conflict = this.conflictState();
    const copy = this.ledgerCopy();

    return copy && conflict?.operationId === copy.id ? copy : undefined;
  });
  readonly conflict = computed(() => this.conflictState() !== null);
  readonly pinRecoveryConflict = computed(() => {
    const conflict = this.conflictState();

    return conflict?.recovery ? conflict.operationId : undefined;
  });
  readonly competingSave = computed(() => this.conflictState()?.competingSave === true);
  readonly batchOutcomeUnknown = computed(() => this.conflictState()?.outcomeUnknown === true);
  readonly syncQuotaRejected = computed(() => this.conflictState()?.quota === true);
  readonly householdBlocksEnabled = computed(() => this.membershipState()?.registry.householdBlocks === true);
  readonly householdAccountsEnabled = computed(() => this.membershipState()?.registry.householdAccounts === true);
  readonly householdUnreadable = computed(() => Boolean(this.householdReadFailure()) && !this.objectState()?.household);

  readonly pinRetirement = this.pinRetirementState.asReadonly();
  readonly recovery = new ExampleRecoverySetup(
    this.api,
    this.vault,
    this.database,
    this.document,
    () => this.document.defaultView?.sessionStorage,
  );
  readonly pending = this.pendingState.asReadonly();
  readonly draftAuthorizationLost = this.draftAuthorizationLostState.asReadonly();
  readonly synchronized = this.synchronizedState.asReadonly();
  readonly verifiedCursor = this.verifiedCursorState.asReadonly();
  readonly membership = this.membershipState.asReadonly();

  readonly volatileWrite = () => {
    const id = this.activeReplicaId();

    return id !== undefined && this.database.volatileWrite?.(id) === true;
  };

  readonly volatileRetryBlocked = () => {
    const id = this.activeReplicaId();

    return id !== undefined && this.database.volatileRetryBlocked?.(id) === true;
  };

  async enrollWithMethod(
    target: VaultTarget,
    method?: WrappingContext['method'],
    replaceId?: string,
    options?: { words?: string; coverHouseholds?: (words: string) => Promise<void> },
  ) {
    const access = this.active(target);

    this.vault.requirePrimary(access.binding);

    if (replaceId) {
      const oldBackup = this.membership()?.verified.head.members.get(replaceId);

      if (oldBackup?.memberKind !== 'recovery' || oldBackup.challenge.ownerId !== access.binding.ownerId) {
        throw new VaultError('revision-conflict');
      }
    }

    // Opening the ledger during approval must read the roster after the membership write settles.
    personalMembership.delete(this.session.cancellation());

    const committed = await this.recovery.enroll(vaultPrivatePath(target), access, method, options);

    this.current(access.signal);
    // Recovery enrollment advances the epoch even when no realtime hint arrives.
    access.replica.stop();
    this.synchronizedState.set(false);

    if (replaceId) {
      try {
        await this.changeAccess(target, {
          recoveryReplacement: {
            oldId: replaceId,
            newId: committed.recoveryDeviceId,
            checkpoint: committed.verified.head.pin.checkpoint,
          },
        });
      } catch {
        throw Object.assign(new Error(), { code: 'recovery_replace_interrupted' });
      }

      this.recovery.status.replaceReady();

      return;
    }

    const refreshed = await this.refreshMembership(target, committed);

    if ('deferred' in refreshed) {
      return;
    }

    this.openingRegistry = refreshed.registry;

    await this.synchronize(target, false);
  }

  async coverHouseholds(
    personal: VaultTarget,
    households: VaultTarget[],
    rpId: string,
    words: string,
    unlock: (method: WrappingContext['method'], signal: AbortSignal) => Promise<string | null>,
  ) {
    const { binding: original, signal: abortSignal } = this.active(personal);
    const setup = new ExampleRecoverySetup(this.api, this.vault, this.database, this.document);
    let uncovered = 0;

    for (const target of households) {
      abortSignal.throwIfAborted();
      const path = vaultPrivatePath(target);

      try {
        const raw = await this.api.vault(`${path}/devices`, undefined, abortSignal);
        const registry = rosterSchema.parse(raw);
        const alreadyCovered = registry.membership.records.some(
          ({ payload: { change } }) =>
            change.kind === 'approve' &&
            change.memberKind === 'recovery' &&
            change.proof.ownerId === original.ownerId &&
            registry.devices.some(
              ({ id, revokedAt, removalRequested }) => id === change.proof.deviceId && !revokedAt && !removalRequested,
            ),
        );

        if (alreadyCovered) {
          continue;
        }

        const binding = await this.vault.localLatestBinding(vaultLocalKey(target));

        if (binding?.ownerId !== original.ownerId || binding.key.generation !== registry.key.generation) {
          uncovered++;

          continue;
        }

        const needsUnlock = binding.method === 'pin-argon2id' || !this.vault.canResume(binding);
        const confirmed = await (needsUnlock ? unlock(binding.method, abortSignal) : '');

        if (confirmed === null) {
          uncovered++;

          continue;
        }

        const pin = binding.method === 'pin-argon2id' ? new TextEncoder().encode(confirmed) : undefined;
        const storage = await this.database.replica(original.ownerId, abortSignal);

        try {
          const custody = await openVaultDevice(this.vault, binding, rpId, {
            pin,
            combinePrf: true,
            signal: abortSignal,
            current: () => abortSignal.throwIfAborted(),
          });
          const id = replicaId(binding.ownerId, binding.key, binding.key.scope);

          setup.pin.set(confirmed);

          await setup.enroll(path, { binding, custody, storage, id, signal: abortSignal }, binding.method, { words });
        } finally {
          pin?.fill(0);
          storage.close();
        }
      } catch {
        abortSignal.throwIfAborted();
        uncovered++;
      } finally {
        this.vault.resume(original);
      }
    }

    return uncovered;
  }

  async watchProof(target: VaultTarget) {
    const registry = this.membershipState()?.registry;

    return registry && watchBackup(this.session, this.active(target), registry);
  }

  async readSpaceUsage(target: VaultTarget) {
    const registry = this.membershipState()?.registry;

    if (registry && this.ready() && this.session.full()) {
      return readVaultSpaceUsage(
        this.active(target),
        this.session,
        registry,
        vaultPrivatePath(target),
        this.vault.cancellation(),
      );
    }

    return undefined;
  }

  personalActivityAccess(target: VaultTarget) {
    const membership = this.membershipState();

    if (
      !membership ||
      membership.registry.household ||
      membership.registry.phase !== 'ready' ||
      target.objectId !== personalLedgerObjectId ||
      target.tenantId !== this.target?.tenantId ||
      target.scopeId !== this.target.scopeId ||
      this.version !== this.session.operationVersion() ||
      !this.ready()
    ) {
      return null;
    }

    const { binding, custody, view, storage, id, signal: scopeSignal } = this.active(target);
    const unlocked = this.vault.cancellation();
    const session = this.session.cancellation();
    const options = {
      api: this.api,
      session: this.session,
      binding,
      crypto: view.crypto,
      custody,
      path: vaultPrivatePath(target),
      registry: () => membership.registry,
    };

    return {
      signal: scopeSignal,
      unlocked,
      session,
      epoch: membership.registry.epoch,
      generation: membership.registry.key.generation,
      load: async (cancellation: AbortSignal, previous?: ActivityCheckpoint) => {
        const activitySignal = AbortSignal.any([scopeSignal, unlocked, session, cancellation]);

        activitySignal.throwIfAborted();

        const { cursor, checkpoint } = await storage.pin(id);

        activitySignal.throwIfAborted();

        const through = { cursor, checkpoint };

        return readPersonalActivity(
          through,
          membership,
          {
            read: (after) => readSyncActivityPage(options, { through, after }, activitySignal),
            open: (envelope) => {
              activitySignal.throwIfAborted();

              return this.vault.readTextEnvelope(envelope);
            },
            crypto: view.crypto,
            signal: activitySignal,
          },
          previous,
        );
      },
    };
  }

  unlock(target: VaultTarget, rpId: string, initialize: boolean, pin?: Uint8Array, options?: UnlockOptions) {
    return this.open(target, rpId, initialize, pin, options);
  }

  async readObject(target: VaultTarget): Promise<void> {
    const access = this.active(target);
    const { storage, id, signal: abortSignal } = access;
    const before = this.objectState();
    const localDraft = await this.personalDraft(target, access)?.read();

    if (localDraft && this.objectState() === before) {
      this.showDraft(localDraft);

      return;
    }

    const { envelope, draft } = await readLocalObject(storage, id, target.objectId);

    this.current(abortSignal);

    await this.show(envelope, target, () => this.objectState() === before, draft?.operationId);
  }

  guard(target: VaultTarget): () => boolean {
    const { signal: abortSignal, binding } = this.active(target);
    const unlocked = this.vault.cancellation();

    return () => !abortSignal.aborted && !unlocked.aborted && this.ready() && this.vault.isSelected(binding);
  }

  async save(
    target: VaultTarget,
    value: string,
    revision?: number,
    authorize?: () => void,
    { editDraft = false, ...feedback }: WriteFeedback & { editDraft?: boolean } = {},
  ): Promise<'synchronized' | void> {
    if (this.membershipState()?.registry.phase === 'rotating') {
      throw new VaultError('unavailable');
    }

    if (target.objectId === householdLedgerObjectId && this.householdBlocksEnabled()) {
      const saved = await this.trySaveHouseholdBlocks(target, value, revision, authorize, feedback);

      if (saved) {
        return 'synchronized' as const;
      }
    }

    return this.saveSingleObject(target, value, revision, authorize, { editDraft, ...feedback });
  }

  async saveObjects(
    target: VaultTarget,
    objects: readonly SyncObjectWrite[],
    authorize: () => void,
    cursor?: number,
    review?: KeptChange,
  ) {
    if (this.membershipState()?.registry.phase === 'rotating') {
      throw new VaultError('unavailable');
    }

    const access = this.active(target);
    const { storage, replica, id, signal: abortSignal } = access;

    const pending = await storage.pending(id);
    const draft = await this.personalDraft(target, access)?.read();

    if (pending || draft) {
      throw new PendingUploadError();
    }

    const prepared = await this.prepareObjectWrites(access, objects, cursor);
    const copy = review && { ...review, id: prepared.operationId };
    const current = () => this.current(abortSignal);
    const keptDraft = await (copy && new LedgerCopyStorage(access, target.objectId, current).prepare(copy));

    current();

    if (!this.ready()) {
      throw new VaultError('stale-operation');
    }

    await replica.enqueue(prepared, authorize, { keptDraft });

    current();

    if (copy) {
      this.ledgerCopy.set(copy);
    }

    this.setPending(true);
    this.synchronizedState.set(false);
  }

  async savePersonalLedger(
    target: VaultTarget,
    after: Ledger,
    revision: number,
    authorize: () => void,
    { online, beforeWrite }: { online: boolean; beforeWrite?: () => void },
  ) {
    const access = this.active(target);
    const { storage, id, view, signal: abortSignal } = access;

    await this.requirePersonalWrite(target, online, authorize);

    if (!online) {
      const local = this.personalDraft(target, access);

      if (!local) {
        throw new VaultError('unavailable');
      }

      const previous = await local.read();
      const base = await (previous ? previous.baseRevision + 1 : storage.revision(id, target.objectId));

      if (base !== revision || previous?.id !== this.localDraftId) {
        throw new VaultError('revision-conflict');
      }

      const envelope = await storage.unit(id, target.objectId);
      const original = await this.show(envelope, target, () => false);

      if (original.revision !== (previous?.baseRevision ?? revision)) {
        throw new VaultError('revision-conflict');
      }

      splitPersonalLedger(after, () => view.crypto.randomUUID(), original.layout);

      const draft = await local.save(JSON.stringify(after), revision, previous, authorize, beforeWrite);
      const copy = personalLedgerCopy(draft.id, original, draft.text);

      this.current(abortSignal);
      this.ledgerCopy.set(copy);

      // Save the verified base before reconnecting can advance this replica.
      await this.persistLedgerCopy(target, copy).catch(() => undefined);

      this.current(abortSignal);
      this.showDraft(draft);

      return;
    }

    const baseLedger = this.currentPersonalLedger();
    const prepared = await planPersonalLedgerBatches(access, this.vault, this.objectState()?.layout, after, revision);
    const { plan } = prepared;
    let { cursor } = prepared;

    for (const writes of plan.stage) {
      const latestRevision = await storage.revision(id, target.objectId);

      if (latestRevision !== revision) {
        throw new VaultError('revision-conflict');
      }

      await this.saveObjects(target, writes, authorize, cursor);

      await this.flushBackedBatch(target, access);

      if (cursor !== undefined) {
        cursor += writes.length;
      }
    }

    await this.saveObjects(
      target,
      plan.publish,
      () => {
        authorize();
        beforeWrite?.();
      },
      cursor,
      hasNewImportReceipt(baseLedger, after) ? { base: baseLedger, proposal: after } : undefined,
    );

    await this.readObject(target);

    await this.retirePersonalBlocks(target, plan.retire);
  }

  async reviewLedgerCopy(target: VaultTarget, memberIds?: readonly string[]) {
    const copy = this.keptLedgerCopy();

    if (!copy || this.batchOutcomeUnknown() || this.pinRecoveryConflict() || this.syncQuotaRejected()) {
      return undefined;
    }

    await this.refreshMembership(target);

    const access = this.active(target);
    const current = () => this.current(access.signal);

    await pullVaultPages(access.replica, this.completePull(target), current);

    const pending = await access.storage.pending(access.id);

    const unknown = await (pending && batchOutcomeUnknown(access.storage, access.id, pending));

    if (pending && unknown) {
      current();

      if (this.conflictState()?.operationId === pending.operationId) {
        this.conflictState.update((conflict) => conflict && { ...conflict, outcomeUnknown: true });
      }

      return undefined;
    }

    const envelope = await access.storage.unit(access.id, target.objectId);
    const object = await this.show(envelope, target, () => false);
    const ledger = currentLedger(copy, object);

    current();

    if (!ledger || this.keptLedgerCopy() !== copy) {
      return undefined;
    }

    const review = reviewKeptLedger(copy, ledger, memberIds);
    const oversized =
      review.next && review.next !== ledger && !this.canReapplyInOneBatch(object, review.next, access.view.crypto);

    return { copy, object, ledger, ...review, oversized, next: oversized ? undefined : review.next };
  }

  async reapplyLedgerCopy(
    target: VaultTarget,
    reviewed: NonNullable<Awaited<ReturnType<VaultResource['reviewLedgerCopy']>>>,
    memberIds: readonly string[] | undefined,
    authorize: () => void,
  ) {
    const fresh = await this.reviewLedgerCopy(target, memberIds);

    if (
      !fresh?.next ||
      fresh.copy !== reviewed.copy ||
      JSON.stringify(fresh.entries) !== JSON.stringify(reviewed.entries) ||
      JSON.stringify(fresh.rows) !== JSON.stringify(reviewed.rows)
    ) {
      throw new VaultError('revision-conflict');
    }

    authorize();

    if (fresh.next === fresh.ledger) {
      await this.useSynchronized(target);

      return;
    }

    const access = this.active(target);
    const current = () => {
      this.current(access.signal);
      authorize();
    };
    const { storage, id, replica } = access;
    const pending = await storage.pending(id);
    const local = this.personalDraft(target, access);
    const draft = await local?.read();

    if (pending?.operationId !== fresh.copy.id && draft?.id !== fresh.copy.id) {
      throw new VaultError('revision-conflict');
    }

    const prepared = await this.prepareReviewedLedger(target, access, fresh.object, fresh.next, current);
    const copy = { id: prepared.operationId, base: fresh.ledger, proposal: fresh.next };
    const keptDraft = await new LedgerCopyStorage(access, target.objectId, current).prepare(copy);
    const pin = await replica.requireWriter();

    await storage.enqueue(id, prepared, pin, {
      current,
      keptDraft,
      ...(pending && { replaceRejected: pending.operationId }),
      ...(local && draft && { localDraft: { key: local.key, envelope: draft.envelope } }),
    });

    this.current(access.signal);
    this.localDraftId = undefined;
    this.ledgerCopy.set(copy);
    this.conflictState.set(null);
    this.synchronizedState.set(false);
    this.setPending(true);

    await this.syncReplica(target, true);
  }

  canRetryChecklistWrite(operationId: string): boolean {
    const conflict = this.conflictState();

    return Boolean(conflict?.operationId === operationId && conflict.revisionConflict && !conflict.outcomeUnknown);
  }

  async useSynchronized(target: VaultTarget, checklistWriteId?: string): Promise<void> {
    await this.refreshMembership(target);

    const access = this.active(target);

    const local = this.personalDraft(target, access);
    const draft = await local?.read();

    const conflict = this.conflictState();
    const operationId = conflict?.operationId;

    this.requireChecklistRejection(checklistWriteId);

    if (draft && draft.id === operationId) {
      const current = () => this.current(access.signal);

      await pullVaultPages(access.replica, this.completePull(target), current);

      const envelope = await access.storage.unit(access.id, target.objectId);
      const object = await this.show(envelope, target, () => false);

      await local?.discard(draft);

      const remaining = await access.storage.pending(access.id);

      current();
      this.localDraftId = undefined;
      this.clearPersonalBlocks();
      this.objectState.set(object);

      await this.clearLedgerCopy(target, access);

      this.conflictState.set(null);
      this.setPending(Boolean(remaining));
      this.synchronizedState.set(!remaining);

      return;
    }

    const { object, hadDraftAssociation } = await acceptSynchronizedReplica(
      access,
      target.objectId,
      this.completePull(target),
      {
        current: () => this.current(access.signal),
        open: (value) => this.show(value, target, () => false),
        operationId: operationId ?? null,
        draft: local && draft && { id: draft.id, key: local.key, envelope: draft.envelope },
      },
    );
    const remainingDraft = await local?.read();
    const remaining = await (local && access.storage.pending(access.id));

    this.current(access.signal);

    if (remainingDraft) {
      this.showDraft(remainingDraft);
      this.conflictState.set(hadDraftAssociation ? null : { operationId: remainingDraft.id, quota: conflict?.quota });

      return;
    }

    this.localDraftId = undefined;
    this.conflictState.set(null);

    await this.clearLedgerCopy(target, access);

    this.clearPersonalBlocks();
    this.objectState.set(object);
    this.householdReadFailure.set(null);
    this.setPending(Boolean(remaining));
    this.synchronizedState.set(!remaining);
  }

  async synchronize(
    target: VaultTarget,
    flush = true,
    allowPasskey = false,
    retirementConsent?: RetirementDraftConsent,
  ): Promise<void> {
    const abortSignal = this.controller.signal;
    const openingRegistry = this.openingRegistry;

    this.openingRegistry = undefined;

    const { registry } = await (openingRegistry
      ? { registry: openingRegistry }
      : this.refreshMembership(target, undefined, allowPasskey).catch((error: unknown) => {
          if (flush) {
            this.noteVolatileSendFailure(error, abortSignal, false);
          }

          throw error;
        }));

    try {
      const membership = this.membershipState();

      if (membership) {
        await this.resumePinRetirement(target, membership, flush, retirementConsent);
      } else if (registry.phase === 'ready') {
        await this.syncReplica(target, flush);
      }
    } catch (error) {
      if (!abortSignal.aborted) {
        await this.keepLedgerCopy(target);

        this.noteUnsupportedLedger(target, error);
        this.noteHouseholdReadFailure(target, error);
        this.rejectDeniedSync(error, target.product);
      }

      if (!(error instanceof VaultError) || error.code !== 'nonce-budget-exhausted') {
        if (flush) {
          this.noteVolatileSendFailure(error, abortSignal);
        }

        throw error;
      }

      await this.changeAccess(target, { budgetGeneration: registry.key.generation });

      if (this.ready()) {
        await this.syncReplica(target, true);
      }
    }
  }

  lockScope(binding = this.binding): void {
    this.close();

    if (binding) {
      this.vault.lockContext(binding);
    } else {
      this.vault.release();
    }
  }

  close(): void {
    this.recovery.pin.set('');
    this.objectState.set(null);
    this.householdReadFailure.set(null);
    this.localDraftId = undefined;
    this.conflictState.set(null);
    this.ledgerCopy.set(undefined);
    this.pinRetirementState.set(null);
    this.controller.abort();
    this.controller = new AbortController();
    this.personalRead = undefined;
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

  async resume(target: VaultTarget, binding: WrappingContext, rpId: string, deferServer = false): Promise<void> {
    this.close();
    const abortSignal = this.controller.signal;

    this.version = this.session.operationVersion();

    this.current(abortSignal);

    if (!this.vault.canResume(binding)) {
      return;
    }

    this.target = { ...target };

    try {
      await this.restoreLocal(target, rpId, { ownerId: binding.ownerId, abortSignal });

      if (!deferServer) {
        const reused = await this.reusePersonalMembership(target);

        if (!reused) {
          await this.refreshOnOpen(target);
        }
      }
    } catch (error) {
      if (!abortSignal.aborted && this.controller.signal === abortSignal) {
        if (this.onlineHousehold && !isTransientVaultFailure(error)) {
          this.close();
          this.vault.release();
        }
      }

      throw error;
    }
  }

  async changeAccess(target: VaultTarget, decision: AccessDecision): Promise<void> {
    await this.updateAccess(target, decision);
  }

  async reviewPinRecoveryWrite(target: VaultTarget) {
    const operationId = this.conflictState()?.operationId;
    const { binding, storage, id, signal: abortSignal } = this.active(target);
    const pending = await storage.pending(id);

    if (!pending || pending.operationId !== operationId || pending.authorization.deviceId === binding.deviceId) {
      return;
    }

    const edits = [];

    for (const { envelope, expectedRevision } of syncWriteMembers(pending)) {
      const text = await this.vault.readTextEnvelope(envelope);

      this.current(abortSignal);
      edits.push({ objectId: envelope.context.objectId, expectedRevision, kind: envelope.context.kind, text });
    }

    if (this.conflictState()?.operationId !== operationId) {
      return;
    }

    return { operationId, edits, outcomeUnknown: this.conflictState()?.outcomeUnknown === true };
  }

  recoveryReminder(target: VaultTarget, ledger: Ledger) {
    return this.deferral.status(vaultPrivatePath(target), ledger);
  }

  readCachedRecoveryReminder(target: VaultTarget) {
    this.deferral.readCached(vaultPrivatePath(target), this.membershipState());
  }

  checkRecoveryReminder(target: VaultTarget, online: boolean, refresh = false) {
    const { signal: abortSignal } = this.active(target);

    return this.deferral.read(vaultPrivatePath(target), this.membershipState(), abortSignal, online, refresh);
  }

  private canReapplyInOneBatch(object: VaultObject, next: Ledger | HouseholdLedger, crypto: Crypto) {
    const newId = () => crypto.randomUUID();

    try {
      if (!isPersonal(next) && (!object.householdLayout || !this.householdBlocksEnabled())) {
        requireLegacyHouseholdWriteText(householdLedgerText(next));

        return true;
      }

      const plan = isPersonal(next)
        ? diffPersonalLedger(object.layout, next, object.revision, newId)
        : diffHouseholdLedger(object.householdLayout, next, object.revision, newId);

      return !plan.stage.length && !plan.retire.length;
    } catch {
      return false;
    }
  }

  private async prepareReviewedLedger(
    target: VaultTarget,
    access: ReturnType<VaultResource['active']>,
    object: VaultObject,
    next: Ledger | HouseholdLedger,
    current: () => void,
  ) {
    const revision = object.revision;

    if (isPersonal(next)) {
      await this.requirePersonalWrite(target, true, current);

      const { plan } = await planPersonalLedgerBatches(access, this.vault, object.layout, next, revision);

      if (plan.stage.length || plan.retire.length) {
        throw new VaultError('unsupported-version');
      }

      return this.prepareObjectWrites(access, plan.publish);
    }

    requireWritableHousehold(object.household, this.householdBlocksEnabled());

    if (!object.householdLayout || !this.householdBlocksEnabled()) {
      const value = householdLedgerText(next);

      await this.requireHouseholdWrite(access, value);

      return prepareSyncWrite(
        access,
        this.vault,
        {
          objectId: target.objectId,
          value,
          expectedRevision: revision,
        },
        current,
      );
    }

    const plan = diffHouseholdLedger(object.householdLayout, next, revision, () => access.view.crypto.randomUUID());

    if (plan.stage.length || plan.retire.length) {
      throw new VaultError('unsupported-version');
    }

    return this.prepareObjectWrites(access, plan.publish, undefined, true);
  }

  private requireChecklistRejection(operationId?: string): void {
    if (operationId && !this.canRetryChecklistWrite(operationId)) {
      throw new VaultError('revision-conflict');
    }
  }

  private async updateAccess(target: VaultTarget, decision: AccessDecision, retirement = false) {
    const context = this.active(target);

    this.vault.requirePrimary(context.binding);
    const path = vaultPrivatePath(target);
    const refresh = (committed?: CheckedMembership) => this.refreshMembership(target, committed, false, retirement);
    const registry = await updateVaultMembership(this.api, path, { ...context, retirement }, decision, refresh);

    this.openingRegistry = this.ready() ? registry : undefined;
  }

  private async saveSingleObject(
    target: VaultTarget,
    value: string,
    revision: number | undefined,
    authorize: (() => void) | undefined,
    { editDraft, onQueued, beforeWrite }: WriteFeedback & { editDraft: boolean },
  ) {
    const access = this.active(target);
    const { storage, replica, id, signal: abortSignal } = access;
    const replaceDraft = editDraft ? this.objectState()?.draft : undefined;
    const savedLocalDraft = await this.savePersonalDraft(target, access, {
      value,
      revision,
      authorize,
      editDraft,
      replaceDraft,
    });

    if (savedLocalDraft) {
      return;
    }

    const readPending = async () => {
      const pending = await storage.pendingEntry(id);

      this.current(abortSignal);

      if (
        pending &&
        (!pending.draft ||
          pending.value.writes.length !== 1 ||
          pending.seen ||
          pending.needsRebase ||
          pending.value.operationId !== replaceDraft ||
          pending.value.writes[0].envelope.context.objectId !== target.objectId)
      ) {
        throw new PendingUploadError();
      }

      return pending?.value;
    };
    const pending = await readPending();

    if (pending?.operationId !== replaceDraft) {
      throw new VaultError('revision-conflict');
    }

    const base = await this.writeBaseRevision(
      target,
      access,
      value,
      pending ? pending.writes[0].expectedRevision : revision,
    );
    const object = { objectId: target.objectId, value, expectedRevision: base };
    const prepared = await prepareSyncWrite(access, this.vault, object, () => this.current(abortSignal));

    this.current(abortSignal);

    if (!this.ready()) {
      throw new VaultError('stale-operation');
    }

    authorize?.();

    try {
      await replica.enqueue(
        prepared,
        () => {
          authorize?.();
          beforeWrite?.();
        },
        { replaceDraft, editable: true },
      );

      onQueued?.(prepared.operationId);
    } catch (error) {
      if (error instanceof VaultError && error.code === 'revision-conflict') {
        // Sync may have claimed the draft while the replacement was being prepared.
        await readPending();
      }

      throw error;
    }

    this.current(abortSignal);

    await this.show(prepared.writes[0].envelope, target, undefined, prepared.operationId);

    this.current(abortSignal);

    this.setPending(true);
    this.synchronizedState.set(false);
  }

  private currentPersonalLedger() {
    const text = this.objectState()?.text;

    return text == null ? emptyLedger() : parseLedger(JSON.parse(text));
  }

  private async trySaveHouseholdBlocks(
    target: VaultTarget,
    value: string,
    expectedRevision: number | undefined,
    authorize: (() => void) | undefined,
    feedback: WriteFeedback,
  ): Promise<boolean> {
    const access = this.active(target);
    const { storage, id } = access;
    const root = await storage.unit(id, target.objectId);
    const object = await this.show(root, target, () => false);

    if (object.revision !== (expectedRevision ?? object.revision)) {
      throw new VaultError('revision-conflict');
    }

    if (root && !object.householdLayout) {
      return false;
    }

    await this.saveHouseholdBlocks(target, access, value, object, { authorize, ...feedback });

    return true;
  }

  private async saveHouseholdBlocks(
    target: VaultTarget,
    access: ReturnType<VaultResource['active']>,
    value: string,
    { revision, householdLayout: previous }: VaultObject,
    { authorize, beforeWrite, onQueued }: WriteFeedback & { authorize?: () => void },
  ): Promise<void> {
    const { storage, replica, id, view, signal: abortSignal } = access;
    const current = () => {
      this.current(abortSignal);

      if (!this.ready() || !this.householdBlocksEnabled()) {
        throw new VaultError('unavailable');
      }
    };

    current();

    const pending = await storage.pending(id);

    if (pending) {
      throw new PendingUploadError();
    }

    const after = { ...(JSON.parse(value) as HouseholdLedger), version: 3 as const };

    let plan = diffHouseholdLedger(previous, after, revision, () => view.crypto.randomUUID());
    let cursor: number | undefined;
    let phase: 'stage' | 'publish' = 'stage';

    try {
      if (plan.stage.length) {
        const pin = await replica.requireWriter();
        const units = await storage.snapshot(id, pin);

        const reused = await reuseStagedHouseholdBlocks(plan, units, previous, (envelope) =>
          this.vault.readTextEnvelope(envelope, 'candidate'),
        );

        plan = reused;

        await replica.requireWriter(pin);

        const capacity = ledgerWriteCapacity(plan);

        const checked = await replica.checkWriteCapacity(capacity);

        cursor = checked;
      }

      const publish = async (writes: readonly SyncObjectWrite[], expectedCursor?: number, confirm = authorize) => {
        current();

        const prepared = await this.prepareObjectWrites(access, writes, expectedCursor, true);

        await replica.enqueue(prepared, () => {
          current();
          confirm?.();
        });

        if (phase === 'publish') {
          onQueued?.(prepared.operationId);
        }

        this.setPending(true);
        this.synchronizedState.set(false);

        await this.flushBackedBatch(target, access);
      };

      for (const batch of plan.stage) {
        const latestRevision = await storage.revision(id, target.objectId);

        if (latestRevision !== revision) {
          throw new VaultError('revision-conflict');
        }

        await publish(batch, cursor);

        if (cursor !== undefined) {
          cursor += batch.length;
        }
      }

      phase = 'publish';

      await publish(plan.publish, cursor, () => {
        authorize?.();
        beforeWrite?.();
      });

      // The index is already committed when retiring a separate batch.
      for (const batch of plan.retire) {
        const pin = await replica.requireWriter();
        const latest = await storage.revision(id, target.objectId);

        if (latest !== revision + 1) {
          break;
        }

        await publish(batch, pin.cursor, current);
      }
    } catch (error) {
      if (error instanceof HttpErrorResponse && error.status === 413) {
        throw new HouseholdStorageLimit();
      }

      if (isTransientVaultFailure(error) && (phase === 'stage' || this.pending())) {
        throw new HouseholdSaveDeferred(phase, error);
      }

      if (this.conflictState()) {
        // The replica already pulled authenticated history to classify this rejection.
        await this.readObject(target);
      }

      throw error;
    }

    await this.readObject(target);

    const pin = await storage.pin(id);

    current();
    this.verifiedCursorState.set(pin.cursor);
    this.synchronizedState.set(true);
  }

  private async resumePinRetirement(
    target: VaultTarget,
    membership: CheckedMembership,
    flush: boolean,
    consent?: RetirementDraftConsent,
  ) {
    const access = this.active(target);
    const { binding, signal: abortSignal, replica } = access;
    const current = () => this.current(abortSignal);
    const vault = this.vault.pinReplacementStorage(binding);
    const { deferred } = await resumePinRetirement(
      {
        ...access,
        vault,
        current,
        consent,
        synchronize: () => this.syncReplica(target, flush),
        pull: () => pullVaultPages(replica, this.completePull(target), current),
        flush: () => this.flushBackedBatch(target, access),
        openEnvelope: (envelope) => this.vault.readTextEnvelope(envelope),
        prepare: (objects, blocks) => this.reprepareObjectWrites(access, objects, blocks),
        replace: (operationId, prepared) => replica.resolve(operationId, prepared, true),
        onConflict: (conflict) => {
          this.setPending(true);
          this.synchronizedState.set(false);
          this.conflictState.set({ ...conflict, recovery: true });
        },
        primary: () => this.vault.openedWithPrimary(this.active(target).binding),
        refresh: () => this.refreshMembership(target, undefined, false, true),
        changeAccess: async (decision) => {
          await this.updateAccess(target, decision, true);

          const updated = this.membershipState();

          if (!updated) {
            throw new VaultError('stale-operation');
          }

          return updated;
        },
      },
      membership,
    );

    current();
    this.pinRetirementState.set(deferred ?? null);
  }

  private async requirePersonalWrite(target: VaultTarget, online: boolean, authorize: () => void) {
    const { signal: abortSignal } = this.active(target);
    const path = vaultPrivatePath(target);

    await this.deferral.read(path, this.membershipState(), abortSignal, online);

    authorize();

    const before = this.objectState()?.text;

    if (this.deferral.status(path, before ? parseLedger(JSON.parse(before)) : emptyLedger())?.due) {
      throw new DeferredRecoveryRequired();
    }
  }

  private async flushBackedBatch(target: VaultTarget, access: ReturnType<VaultResource['active']>) {
    await this.rememberPendingLedgerCopy(target, access);

    await synchronizeVaultReplica({
      access,
      objectId: target.objectId,
      flush: true,
      backed: true,
      current: () => this.current(access.signal),
      onPending: () => undefined,
      onConflict: (conflict) => this.conflictState.set(conflict),
    })
      .catch((error: unknown) => {
        this.current(access.signal);
        this.rejectRollbackDenial(error, target.product);
        this.noteVolatileSendFailure(error, access.signal);

        throw error;
      })
      .catch(async (error: unknown) => {
        await this.keepLedgerCopy(target);

        throw error;
      });

    this.setPending(Boolean(this.localDraftId));

    if (!this.localDraftId && this.ledgerCopy()) {
      await this.clearLedgerCopy(target, access);
    }
  }

  private async retirePersonalBlocks(target: VaultTarget, batches: ReturnType<typeof diffPersonalLedger>['retire']) {
    if (!batches.length) {
      return;
    }

    const access = this.active(target);

    await this.flushBackedBatch(target, access);

    for (const writes of batches) {
      await this.saveObjects(target, writes, () => this.current(access.signal));

      await this.flushBackedBatch(target, access);
    }
  }

  private async keepLedgerCopy(target: VaultTarget) {
    const copy = this.keptLedgerCopy();

    if (!copy) {
      return;
    }

    await this.persistLedgerCopy(target, copy).catch(() => undefined);
  }

  private async persistLedgerCopy(target: VaultTarget, copy: LedgerCopy) {
    const access = this.active(target);
    const pending = await access.storage.pending(access.id);

    if (pending && pending.operationId !== copy.id) {
      return;
    }

    await new LedgerCopyStorage(access, target.objectId, () => this.current(access.signal)).save(
      copy,
      Boolean(pending),
    );
  }

  private async clearLedgerCopy(target: VaultTarget, access: ReturnType<VaultResource['active']>) {
    if (target.objectId !== personalLedgerObjectId && target.objectId !== householdLedgerObjectId) {
      return;
    }

    const copyId = this.ledgerCopy()?.id ?? this.conflictState()?.operationId;

    this.ledgerCopy.set(undefined);

    if (copyId) {
      await new LedgerCopyStorage(access, target.objectId, () => this.current(access.signal))
        .clear(copyId)
        .catch(() => undefined);
    }

    const { id, binding, storage } = access;

    // Resolve ciphertext left if a previous tab closed immediately after acknowledgment.
    await removeOrphanedReviewCopies(storage, id, binding.deviceId).catch(() => undefined);
  }

  private async rememberPendingLedgerCopy(
    target: VaultTarget,
    access: ReturnType<VaultResource['active']>,
    flush = true,
  ) {
    const ledger = target.objectId === householdLedgerObjectId || target.objectId === personalLedgerObjectId;

    if (!flush || !ledger) {
      return;
    }

    const pending = await access.storage.pending(access.id);

    if (!pending || this.ledgerCopy()?.id === pending.operationId) {
      return;
    }

    const stored = await new LedgerCopyStorage(access, target.objectId, () => this.current(access.signal))
      .read(pending.operationId)
      .catch(() => undefined);
    let copy = stored;

    if (!copy && target.objectId === householdLedgerObjectId) {
      const candidate = await readHouseholdCopy(access, this.vault, pending).catch(() => undefined);

      copy = candidate;
    }

    this.current(access.signal);

    this.ledgerCopy.set(copy);

    if (copy && !stored) {
      await this.persistLedgerCopy(target, copy).catch(() => undefined);
    }
  }

  private async rememberPersonalDraft(
    target: VaultTarget,
    access: ReturnType<VaultResource['active']>,
    draft: { id: string; baseRevision: number; text: string },
  ) {
    const remembered = this.ledgerCopy();

    if (remembered?.id === draft.id) {
      await this.persistLedgerCopy(target, remembered).catch(() => undefined);

      return;
    }

    const saved = await new LedgerCopyStorage(access, target.objectId, () => this.current(access.signal))
      .read(draft.id)
      .catch(() => undefined);

    if (saved) {
      this.ledgerCopy.set(saved);

      return;
    }

    const prior = await access.storage.unit(access.id, target.objectId);
    const original = await this.show(prior, target, () => false);

    if (original.revision === draft.baseRevision) {
      const copy = personalLedgerCopy(draft.id, original, draft.text);

      this.ledgerCopy.set(copy);

      await this.persistLedgerCopy(target, copy).catch(() => undefined);

      return;
    }

    this.ledgerCopy.set(undefined);
  }

  private async syncPersonalDraft(
    target: VaultTarget,
    access: ReturnType<VaultResource['active']>,
    local: PersonalVaultDraft,
    draft: NonNullable<Awaited<ReturnType<PersonalVaultDraft['read']>>>,
  ) {
    const current = () => this.current(access.signal);

    let competingSave = false;

    try {
      await this.rememberPersonalDraft(target, access, draft).catch(() => undefined);

      current();

      const retained = this.ledgerCopy();

      await synchronizeVaultReplica({
        access,
        objectId: target.objectId,
        flush: true,
        backed: true,
        current,
        onPending: () => undefined,
        onConflict: (conflict) => this.conflictState.set(conflict),
      });

      const envelope = await access.storage.unit(access.id, target.objectId);
      const base = await this.show(envelope, target, () => false);

      if (base.revision !== draft.baseRevision) {
        competingSave = base.revision > draft.baseRevision;

        throw new VaultError('revision-conflict');
      }

      let retire: ReturnType<typeof diffPersonalLedger>['retire'] = [];

      const operationId = await local.promote(
        draft,
        access.replica,
        async ({ text, baseRevision }) => {
          const plan = await preparePersonalLedgerBatches({
            access,
            vault: this.vault,
            current,
            revision: baseRevision,
            after: parseLedger(JSON.parse(text)),
            previous: base.layout,
            stage: async (writes, cursor) => {
              const { value } = await preparePersonalBatch(access, this.vault, writes, current, cursor);

              await access.replica.enqueue(value, current, { localDraftId: draft.id });

              await this.flushBackedBatch(target, access);
            },
          });

          retire = plan.retire;

          return plan.value;
        },
        retained?.id === draft.id
          ? (id) => new LedgerCopyStorage(access, target.objectId, current).prepare({ ...retained, id })
          : undefined,
      );

      current();
      this.localDraftId = undefined;

      if (retained?.id === draft.id) {
        this.ledgerCopy.set({ ...retained, id: operationId });
      }

      await this.retirePersonalBlocks(target, retire);
    } catch (error) {
      if (
        this.localDraftId === draft.id &&
        !this.conflictState() &&
        (isSyncConflict(error) || error instanceof LedgerStorageLimit)
      ) {
        this.conflictState.set({ operationId: draft.id, quota: error instanceof LedgerStorageLimit, competingSave });
      }

      throw error;
    }
  }

  private async syncReplica(target: VaultTarget, flush: boolean): Promise<void> {
    const access = this.active(target);
    const local = this.personalDraft(target, access);
    const draft = await local?.read();

    await this.rememberPendingLedgerCopy(target, access, flush);

    if (local && draft) {
      if (!flush) {
        return;
      }

      await this.syncPersonalDraft(target, access, local, draft);
    }

    const held = await this.holdHouseholdWrite(target, access, flush);

    if (held) {
      return;
    }

    await this.resumeBudgetWrite(target, access, flush);

    const result = await synchronizeVaultReplica({
      access,
      objectId: target.objectId,
      flush,
      backed: this.completePull(target),
      current: () => this.current(access.signal),
      onPending: (envelope) => this.observePending(access.binding, flush, envelope),
      onConflict: (conflict) => this.conflictState.set(conflict),
    }).catch(async (error) => {
      if (isSyncConflict(error)) {
        const heldAfterRefresh = await this.holdHouseholdWrite(target, access, flush);

        if (heldAfterRefresh) {
          return { synced: false as const, envelope: undefined, draft: undefined };
        }
      }

      throw error;
    });

    if (!result.synced) {
      if (result.envelope) {
        await this.show(result.envelope, target, undefined, result.draft);
      }

      return;
    }

    this.verifiedCursorState.set(this.backupPage ? result.cursor : null);

    await this.show(result.envelope, target);

    this.setPending(false);
    this.synchronizedState.set(true);

    await this.clearLedgerCopy(target, access);

    this.conflictState.set(null);
  }

  private async savePersonalDraft(
    target: VaultTarget,
    access: ReturnType<VaultResource['active']>,
    {
      value,
      revision,
      authorize,
      editDraft,
      replaceDraft,
    }: { value: string; revision?: number; authorize?: () => void; editDraft: boolean; replaceDraft?: string },
  ): Promise<boolean> {
    const local = this.personalDraft(target, access);

    if (!local) {
      return false;
    }

    const previous = await local.read();
    const writerReady = await (editDraft && this.hasWriter(access.replica));

    if (!previous && (!editDraft || writerReady)) {
      return false;
    }

    const base = await (previous ? previous.baseRevision + 1 : access.storage.revision(access.id, target.objectId));

    if (!editDraft || revision !== base || previous?.id !== replaceDraft) {
      throw new VaultError('revision-conflict');
    }

    const draft = await local.save(value, base, previous, authorize);

    // Keep the verified base before a reconnect can advance the local replica.
    await this.rememberPersonalDraft(target, access, draft).catch(() => undefined);

    this.current(access.signal);
    this.showDraft(draft);

    return true;
  }

  private async hasWriter(replica: SyncReplica): Promise<boolean> {
    try {
      await replica.requireWriter();

      return true;
    } catch (error) {
      if (error instanceof VaultError && error.code === 'writer-sync-required') {
        return false;
      }

      throw error;
    }
  }

  private personalDraft(
    target: VaultTarget,
    { storage, custody, id, binding, view, signal: abortSignal }: ReturnType<VaultResource['active']>,
  ) {
    if (this.offlinePersonal && !this.onlineHousehold && target.objectId === personalLedgerObjectId) {
      return new PersonalVaultDraft(storage, custody, id, binding, {
        crypto: view.crypto,
        current: () => this.current(abortSignal),
        usage: storage.encryptionUsage?.(keyDomainId(binding.ownerId, deviceCustodyContext(binding).key)),
      });
    }

    return undefined;
  }

  private showDraft(draft: { id: string; text: string; baseRevision: number }): void {
    this.clearPersonalBlocks();
    this.localDraftId = draft.id;
    const next = { text: draft.text, revision: draft.baseRevision + 1, draft: draft.id };

    if (!sameReplicaObject(this.objectState(), next)) {
      this.objectState.set(next);
    }

    this.setPending(true);
    this.synchronizedState.set(false);
  }

  private async resumeBudgetWrite(target: VaultTarget, access: ReturnType<VaultResource['active']>, flush: boolean) {
    const { storage, replica, id, binding, signal: abortSignal } = access;
    const membership = this.membershipState()?.verified;
    const pending = await (flush && storage.pending(id));

    if (!pending || !membership) {
      return;
    }

    const members = syncWriteMembers(pending);
    const generation = members[0].envelope.context.key.generation;

    if (generation >= binding.key.generation || !wasBudgetRotated(membership, generation)) {
      return;
    }

    const current = () => this.current(abortSignal);

    await pullVaultPages(replica, this.completePull(target), current);

    const alreadyPublished = await storage.pendingSeen(id, pending.operationId);

    if (alreadyPublished) {
      await storage.acknowledged(id, pending.operationId);

      return;
    }

    try {
      const objects: SyncObjectWrite[] = [];

      for (const { envelope, expectedRevision } of members) {
        const text = await this.vault.readTextEnvelope(envelope);

        current();
        objects.push({
          objectId: envelope.context.objectId,
          expectedRevision,
          text,
          ...(envelope.context.kind === 'tombstone' && { kind: 'tombstone' as const }),
        });
      }

      const householdBatch = target.objectId === householdLedgerObjectId && pending.householdBlocks === true;
      const prepared = await this.reprepareObjectWrites(access, objects, householdBatch);

      await replica.resolve(pending.operationId, prepared, true);
    } catch (error) {
      if (error instanceof VaultError && ['revision-conflict', 'unsupported-version'].includes(error.code)) {
        const outcomeUnknown = await batchOutcomeUnknown(storage, id, pending);

        current();
        this.conflictState.set({ operationId: pending.operationId, outcomeUnknown });
      }

      throw error;
    }
  }

  private async holdHouseholdWrite(
    target: VaultTarget,
    { storage, id, binding, signal: abortSignal }: ReturnType<VaultResource['active']>,
    flush: boolean,
  ): Promise<boolean> {
    if (!flush || target.objectId !== householdLedgerObjectId) {
      return false;
    }

    const pending = await storage.pending(id);

    if (!pending) {
      return false;
    }

    // An enabled block batch already targets the block format. Flush reconciles its exact receipt.
    if (pending.householdBlocks && this.householdBlocksEnabled()) {
      return false;
    }

    const current = () => this.current(abortSignal);

    const unit = (objectId: string) => storage.unit(id, objectId);
    const envelope = await unit(target.objectId);
    const committed = await openHouseholdObject(binding, this.vault, unit, envelope);

    current();

    const blocked = pending.householdBlocks ? !this.householdBlocksEnabled() : committed.household?.version === 3;

    if (!blocked) {
      return false;
    }

    const seen = await storage.pendingSeen(id, pending.operationId);

    current();

    if (seen) {
      return false;
    }

    const outcomeUnknown = await batchOutcomeUnknown(storage, id, pending);

    current();

    // Keep an incompatible operation available for explicit discard.
    this.householdReadFailure.set(null);
    this.objectState.set(committed);
    this.setPending(true);
    this.conflictState.set({ operationId: pending.operationId, outcomeUnknown });

    return true;
  }

  private async writeBaseRevision(
    target: VaultTarget,
    access: ReturnType<VaultResource['active']>,
    text: string,
    expected?: number,
  ) {
    if (target.objectId !== householdLedgerObjectId) {
      return expected;
    }

    const revision = await this.requireHouseholdWrite(access, text);

    return expected ?? revision;
  }

  private async requireHouseholdWrite(access: ReturnType<VaultResource['active']>, text: string) {
    if (this.householdUnreadable()) {
      throw new VaultError('corrupt');
    }

    const { storage, binding, id, signal: abortSignal } = access;
    const envelope = await storage.unit(id, householdLedgerObjectId);
    const root = await openReplicaObject(binding, this.vault, householdLedgerObjectId, envelope);

    this.current(abortSignal);
    requireWritableHousehold(this.objectState()?.household);

    if (envelope && root.text === null) {
      throw new VaultError('corrupt');
    }

    if (root.text !== null) {
      requireLegacyHouseholdText(root.text);
    }

    requireLegacyHouseholdWriteText(text);

    return root.revision;
  }

  private reprepareObjectWrites(
    access: ReturnType<VaultResource['active']>,
    objects: readonly SyncObjectWrite[],
    householdBatch: boolean,
  ) {
    // Separate retirements are only safe at their original head. A newer index may reuse the blocks.
    if (householdBatch && objects.every(({ kind }) => kind === 'tombstone')) {
      throw new VaultError('revision-conflict');
    }

    return this.prepareObjectWrites(access, objects, undefined, householdBatch);
  }

  private async prepareObjectWrites(
    access: ReturnType<VaultResource['active']>,
    objects: readonly SyncObjectWrite[],
    cursor?: number,
    householdBatch = false,
  ) {
    const { storage, replica, id, signal: abortSignal, binding, custody, view } = access;
    const current = () => this.current(abortSignal);
    const pin = await replica.requireWriterAt(cursor);

    const legacyHousehold = this.target?.objectId === householdLedgerObjectId && !householdBatch;

    if (householdBatch && !this.householdBlocksEnabled()) {
      throw new VaultError('unsupported-version');
    }

    for (const { objectId, expectedRevision, kind, text } of objects) {
      const root = objectId === householdLedgerObjectId;

      requireWritableObject(legacyHousehold, householdBatch, root, kind);

      const revision = await (!householdBatch && root
        ? this.requireHouseholdWrite(access, text)
        : storage.revision(id, objectId));

      if (revision !== expectedRevision) {
        throw new VaultError('revision-conflict');
      }
    }

    await replica.requireWriter(pin);

    const prepared = await prepareSyncWrites(
      { crypto: view.crypto, binding, custody, pin, current },
      objects,
      (context, text) => this.vault.prepare(context, text),
      householdBatch,
    );

    await replica.requireWriter(pin);

    current();

    return prepared;
  }

  private activeReplicaId(): string | undefined {
    const binding = this.binding;

    return binding && replicaId(binding.ownerId, binding.key, binding.key.scope);
  }

  private discardActiveReplica(): void {
    const binding = this.binding;

    if (!binding) {
      return;
    }

    if (this.volatileWrite()) {
      this.localDraftId = undefined;
    }

    this.database.discardReplica?.(binding.ownerId, binding.key);
  }

  private noteVolatileSendFailure(error: unknown, abortSignal: AbortSignal, signedSync = true): void {
    const id = this.activeReplicaId();

    const sameSession = this.session.operationVersion() === this.version;

    if (!id || abortSignal.aborted || !sameSession || error instanceof VaultUnlockPaused) {
      return;
    }

    if (this.lostVolatileAccess(error, signedSync) && this.database.volatileWrite?.(id)) {
      if (this.offlinePersonal) {
        this.lockRevokedPersonal();
      } else {
        this.discardActiveReplica();
        this.lockScope();
      }

      return;
    }

    this.database.volatileSendFailed?.(id, shouldRetryVolatileSend(error));
  }

  private lostVolatileAccess(error: unknown, signedSync: boolean): boolean {
    if (error instanceof VaultError) {
      return error.code === 'stale-operation';
    }

    const product = this.binding?.key.product;

    if (
      !product ||
      !(error instanceof HttpErrorResponse) ||
      error.status !== 403 ||
      rollbackVaultDenial(error, product)
    ) {
      return false;
    }

    const code = error.error?.error;

    // Only signed sync distinguishes a missing current device from missing device authorization.
    return code === 'scope_access_denied' || (signedSync && code === 'device_approval_required');
  }

  private lockRevokedPersonal(discardReplica = true): Error {
    const hadStoredDraft = this.localDraftId !== undefined && !this.volatileWrite();

    if (this.binding) {
      if (discardReplica) {
        this.discardActiveReplica();
      }

      rememberRevokedDevice(this.document.defaultView, this.binding);
      this.session.forgetOfflineEligibility?.();
      this.lockScope();
    }

    if (hadStoredDraft) {
      this.draftAuthorizationLostState.set(true);
    }

    return new VaultError('recovery-required');
  }

  private rejectRollbackDenial(error: unknown, product: VaultTarget['product']): void {
    if (!rollbackVaultDenial(error, product)) {
      return;
    }

    this.lockScope();

    throw new VaultError('unsupported-version');
  }

  private rejectDeniedSync(error: unknown, product: VaultTarget['product']): void {
    this.rejectRollbackDenial(error, product);

    if (error instanceof HttpErrorResponse && error.status === 403) {
      this.lockDeniedScope(error, true);
    }
  }

  private lockDeniedScope(error: HttpErrorResponse, signedSync: boolean): void {
    const lostAccess = this.lostVolatileAccess(error, signedSync);

    if (this.offlinePersonal) {
      throw this.lockRevokedPersonal(lostAccess);
    }

    if (lostAccess) {
      this.discardActiveReplica();
    }

    if (lostAccess || !signedSync) {
      this.lockScope();
    }
  }

  private async open(
    target: VaultTarget,
    rpId: string,
    initialize: boolean,
    pin?: Uint8Array,
    options?: UnlockOptions,
  ) {
    const updateRequired = this.generationUpdateState();
    const returnRequest = this.onlineHousehold ? options?.returnRequest : undefined;

    returnRequest?.throwIfAborted();

    this.close();
    this.generationUpdateState.set(updateRequired);
    this.vault.release();
    const abortSignal = this.controller.signal;
    const vaultLifetime = this.vault.cancellation();
    const cancellation = returnRequest && AbortSignal.any([returnRequest, vaultLifetime, this.session.cancellation()]);
    const cancelOpen = () => {
      if (abortSignal.aborted) {
        return;
      }

      // An existing vault lock already invalidates custody. Close only this resource in that case.
      if (vaultLifetime.aborted) {
        this.close();

        return;
      }

      const binding =
        this.binding ??
        this.vault
          .knownBindings()
          .find(
            ({ key: { scope } }) =>
              scope.kind === 'resource' && scope.tenantId === target.tenantId && scope.resourceId === target.scopeId,
          );

      this.lockScope(binding);
    };

    // Membership verification uses the resource signal after local custody opens.
    cancellation?.addEventListener('abort', cancelOpen, { once: true });

    try {
      cancellation?.throwIfAborted();

      await this.openResource(target, rpId, initialize, pin, { ...options, abortSignal });
    } catch (error) {
      this.handleOpenFailure(error, abortSignal, options?.waitingPin);

      throw error;
    } finally {
      cancellation?.removeEventListener('abort', cancelOpen);
    }
  }

  private handleOpenFailure(error: unknown, abortSignal: AbortSignal, waitingPin?: boolean): void {
    if (!abortSignal.aborted && this.controller.signal === abortSignal) {
      if (error instanceof VaultUnlockPaused || waitingPin) {
        this.lockScope();
      } else if (this.onlineHousehold && !isTransientVaultFailure(error) && !this.keepHouseholdOpen(error)) {
        this.close();
        this.vault.release();
      }
    }
  }

  private async openResource(
    target: VaultTarget,
    rpId: string,
    initialize: boolean,
    pin: Uint8Array | undefined,
    options: UnlockOptions & { abortSignal: AbortSignal },
  ) {
    const { mode = 'sync', abortSignal, deferred, heldPasskeyOnly } = options;

    this.target = { ...target };
    this.version = this.session.operationVersion();
    const view = this.document.defaultView;
    const ownerId = this.vaultOwner();
    const local = !initialize && mode === 'local';

    if (!view || !ownerId || !(local || this.session.full())) {
      throw new VaultError('unavailable');
    }

    if (!initialize) {
      await this.openRetainedResource(target, rpId, pin, ownerId, options);

      return;
    }

    const { binding, custody, registry } = await initializeVault({
      path: vaultPrivatePath(target),
      target,
      view,
      ownerId,
      rpId,
      pin,
      api: this.api,
      auth: this.auth,
      vault: this.vault,
      backedSample: this.backupPage,
      use: this.use,
      deferred,
      heldPasskeyOnly,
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
      abortSignal,
      current: () => this.current(abortSignal),
    });

    this.recovery.status.confirm(vaultPrivatePath(target), ownerId, { registry, verified });
    this.selectReplica(vaultPrivatePath(target), binding, custody, storage, registry.epoch);
    this.membershipState.set({ registry, verified, deviceId: binding.deviceId });

    if (deferred) {
      await this.deferral
        .read(vaultPrivatePath(target), this.membershipState(), abortSignal, true)
        .catch(() => undefined);
    }

    this.openingRegistry = registry;
    this.objectState.set({ text: null, revision: 0 });

    if (!this.backupPage) {
      await this.synchronize(target, false);
    }

    const currentBinding = this.binding ?? binding;

    await this.database.enableReplicaMemory?.(storage, currentBinding, abortSignal);

    this.current(abortSignal);
    this.vault.writer().attachUsage?.(storage.encryptionUsage?.(keyDomainId(ownerId, currentBinding.key)));
  }

  private async openRetainedResource(
    target: VaultTarget,
    rpId: string,
    pin: Uint8Array | undefined,
    ownerId: string,
    {
      mode = 'sync',
      method,
      abortSignal,
      returnRequest,
      accepted,
      localGesture,
      heldPasskeyOnly,
      waitingPin,
      sharedOpening,
    }: UnlockOptions & { abortSignal: AbortSignal },
  ) {
    const pinUnlock = Boolean(pin ?? waitingPin);

    this.verifyingUnlock.set(Boolean(method));
    let publish: (() => void) | undefined;
    let discard: (() => void) | undefined;

    try {
      if (sharedOpening) {
        const opened = await this.vault.openHousehold(sharedOpening.primary, sharedOpening.method, rpId);

        this.current(abortSignal);

        if (!opened) {
          throw new VaultError('unavailable');
        }
      }

      const localOptions: RestoreOptions = {
        pin,
        ownerId,
        abortSignal,
        returnRequest,
        allowPasskey: !waitingPin && (mode === 'verify' || !pin),
        method,
        accepted,
        localGesture,
        heldPasskeyOnly,
        waitingPin,
        waitingPasskey: (keep, clear) => {
          publish = keep;
          discard = clear;
        },
      };

      await this.restoreLocal(target, rpId, sharedOpening ? { ownerId, abortSignal, returnRequest } : localOptions);

      if (pin) {
        accepted?.();
      }

      await finishLocalOpen(mode, pin, {
        sync: () => this.synchronize(target, false, true),
        verify: () => this.refreshOnOpen(target, pinUnlock, !pinUnlock, Boolean(method)),
      });

      publish?.();
    } finally {
      discard?.();

      if (!abortSignal.aborted) {
        this.verifyingUnlock.set(false);
      }
    }
  }

  private observePending(binding: WrappingContext, flush: boolean, envelope?: DataEnvelope): void {
    this.setPending(Boolean(envelope));

    if (envelope) {
      this.synchronizedState.set(false);
    }

    const object = this.objectState();

    if (flush && envelope && object?.draft) {
      this.objectState.set({ ...object, draft: undefined });
    }

    if (envelope && envelope.context.key.generation < binding.key.generation) {
      this.vault.requirePrimary(binding);
    }
  }

  private setPending(pending: boolean): void {
    this.pendingState.set(pending);
    const owner = this.binding?.ownerId ?? this.vaultOwner();

    if (!owner || !this.target) {
      return;
    }

    const { tenantId, scopeId, objectId } = this.target;

    this.documentWork.setPending(
      JSON.stringify([owner, tenantId, scopeId, objectId]),
      pending || Boolean(this.localDraftId),
    );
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

  private async refreshOnOpen(target: VaultTarget, pin = false, allowPasskey = false, pauseUnlock = false) {
    const refresh = () => this.refreshMembership(target, undefined, allowPasskey, false, pauseUnlock);

    if (this.onlineHousehold) {
      const { registry } = await refresh();

      this.openingRegistry = registry;

      return;
    }

    const { id, storage } = this.active(target);
    const retained = await (this.backupPage && pin && storage.hasVerifiedControl(id));

    return refreshWhileOnline(async () => {
      const { registry } = await refresh();

      this.openingRegistry = registry;
    }, Boolean(retained));
  }

  private async reusePersonalMembership(target: VaultTarget): Promise<boolean> {
    if (!this.offlinePersonal) {
      return false;
    }

    const { binding, id, storage, signal: abortSignal } = this.active(target);
    const cached = personalMembership.get(this.session.cancellation());

    if (cached?.binding !== wrappingAad(binding) || Date.now() - cached.checkedAt >= personalMembershipFreshFor) {
      return false;
    }

    const pin = await storage.membershipPin(id);

    this.current(abortSignal);

    const { epoch, checkpoint } = cached.access.verified.head.pin;

    if (pin?.epoch !== epoch || pin.checkpoint !== checkpoint) {
      return false;
    }

    // Personal already permits local reads. Its first sync still checks server access with signed device proof.
    this.membershipState.set(cached.access);
    this.openingRegistry = cached.access.registry;

    return true;
  }

  private async refreshMembership(
    target: VaultTarget,
    committed?: CheckedMembership,
    allowPasskey = false,
    retirement = false,
    pauseUnlock = false,
  ) {
    this.openingRegistry = undefined;
    const { binding, storage, id, signal: abortSignal, custody } = this.active(target);
    const session = this.session.cancellation();

    if (this.offlinePersonal) {
      personalMembership.delete(session);
    }

    const path = vaultPrivatePath(target);
    const access = await readVaultMembership(
      this.api,
      this.vault,
      path,
      { binding, storage, signal: abortSignal, custody },
      { expected: vaultLocalKey(target), committed, allowPasskey, retirement, pauseUnlock },
    ).catch((error: unknown) => {
      this.current(abortSignal);

      this.rejectRollbackDenial(error, binding.key.product);

      const code = error instanceof VaultError ? error.code : undefined;

      if (
        (this.onlineHousehold || this.offlinePersonal) &&
        error instanceof HttpErrorResponse &&
        error.status === 403
      ) {
        this.lockDeniedScope(error, false);

        throw error;
      }

      this.rejectAlternate(error, abortSignal);
      const unlockRequired = code === 'unlock-to-update';
      const passkeyCancelled = allowPasskey && code === 'cancelled';

      if (unlockRequired || passkeyCancelled) {
        this.vault.dropWaitingFor(binding);
        this.clearPersonalBlocks();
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

    this.recovery.status.confirm(path, binding.ownerId, { registry, verified });

    if (!access.binding) {
      if (this.offlinePersonal) {
        throw this.lockRevokedPersonal();
      }

      this.discardActiveReplica();
      this.vault.lockContext(binding);
      this.close();

      throw new VaultError('recovery-required');
    }

    this.updateReplicaBinding(access.binding, registry);

    if (access.grants && this.vault.openedWithPrimary(access.binding)) {
      await installScopeHistory(this.vault, access.binding, custody, access.grants);
    }

    await storage.advanceControl(id, { epoch: registry.epoch, generation: registry.key.generation });

    this.current(abortSignal);

    if (access.binding !== binding) {
      this.selectReplica(path, access.binding, custody, storage, registry.epoch);
    }

    const current = { registry, verified, deviceId: access.binding.deviceId };

    this.membershipState.set(current);

    if (!this.onlineHousehold && this.backupPage) {
      await this.deferral.read(path, current, abortSignal, true, true).catch(() => undefined);

      this.current(abortSignal);
    }

    this.generationUpdateState.set(false);

    if (this.offlinePersonal && registry.phase === 'ready') {
      personalMembership.set(session, { binding: wrappingAad(access.binding), access: current, checkedAt: Date.now() });
    }

    return { registry, verified };
  }

  /** Open retained local state before checking for a newer signed generation. */
  private async restoreLocal(
    target: VaultTarget,
    rpId: string,
    { abortSignal, returnRequest, ...options }: RestoreOptions,
  ): Promise<void> {
    const {
      binding: local,
      custody,
      storage,
      pinned,
    } = await openLocalVault({
      vault: this.vault,
      database: this.database,
      memory: true,
      key: vaultLocalKey(target),
      rpId,
      view: this.document.defaultView,
      ...options,
      signal: returnRequest ? AbortSignal.any([abortSignal, returnRequest]) : abortSignal,
      current: () => {
        returnRequest?.throwIfAborted();
        this.current(abortSignal);
      },
    });

    const id = replicaId(local.ownerId, local.key, local.key.scope);

    this.selectReplica(vaultPrivatePath(target), local, custody, storage, pinned.epoch);

    const { envelope, pending, draft } = await readLocalObject(storage, id, target.objectId);

    this.current(abortSignal);
    this.setPending(pending);

    try {
      await this.show(envelope, target, undefined, draft?.operationId);
    } catch (error) {
      if (!this.keepHouseholdOpen(error)) {
        throw error;
      }
    }

    this.current(abortSignal);

    const localDraft = await this.personalDraft(target, this.active(target))?.read();

    if (localDraft) {
      this.showDraft(localDraft);
    }

    this.verifiedCursorState.set(
      this.backupPage && pinned.cursor > 0 && !this.householdUnreadable() ? pinned.cursor : null,
    );
  }

  private keepHouseholdOpen(error: unknown): boolean {
    const failure = this.householdReadFailure();

    return failure !== null && failure === error && this.vault.ready();
  }

  private noteUnsupportedLedger(target: VaultTarget, error: unknown): void {
    if (!(
      (target.objectId === personalLedgerObjectId || target.objectId === householdLedgerObjectId) &&
      vaultErrorCode(error) === 'unsupported-version'
    )) {
      return;
    }

    this.synchronizedState.set(false);
    this.verifiedCursorState.set(null);
    this.objectState.set(null);
    this.clearPersonalBlocks();
  }

  private noteHouseholdReadFailure(target: VaultTarget, error: unknown): void {
    if (target.objectId !== householdLedgerObjectId || vaultErrorCode(error) !== 'corrupt') {
      return;
    }

    this.synchronizedState.set(false);
    this.verifiedCursorState.set(null);
    this.householdReadFailure.set(error);
  }

  private selectReplica(
    path: string,
    binding: WrappingContext,
    custody: DeviceCustody,
    storage: IndexedDbReplicaStorage,
    minimumEpoch: number,
  ) {
    const abortSignal = this.controller.signal;
    const household = this.target?.objectId === householdLedgerObjectId;

    this.clearPersonalBlocks();

    if (this.target?.objectId === personalLedgerObjectId) {
      const cancellation = AbortSignal.any([abortSignal, this.session.cancellation(), this.vault.cancellation()]);
      const read: NonNullable<VaultResource['personalRead']> = { signal: cancellation, binding };

      cancellation.addEventListener(
        'abort',
        () => {
          read.blocks = undefined;
        },
        { once: true },
      );

      this.personalRead = read;
    }

    this.binding = binding;
    this.custody = custody;
    this.storage = storage;
    storage.fenceWrites?.((work) => custody.withCurrentBinding(work));
    this.replica?.stop();
    const usage = storage.encryptionUsage?.(keyDomainId(binding.ownerId, binding.key));

    if (usage) {
      this.vault.writer().begin(binding, usage);
    } else {
      this.vault.writer().begin(binding);
    }

    this.draftAuthorizationLostState.set(false);
    this.replica = vaultReplica({
      api: this.api,
      session: this.session,
      path,
      crypto: this.document.defaultView!.crypto,
      custody,
      binding,
      storage,
      vault: household
        ? {
            readEnvelope: (envelope) => this.vault.readEnvelope(envelope, false, 'candidate'),
            writer: this.vault.writer,
          }
        : this.vault,
      registry: () => this.membershipState()?.registry,
      membership: () => this.membershipState()?.verified,
      minimumEpoch,
      memoryCancellation: () => storage.memoryCancellation?.(),
      onPushFailure: (error) => this.noteVolatileSendFailure(error, abortSignal),
      verifyState: household
        ? async (unit) => {
            const root = await unit(householdLedgerObjectId);

            await openHouseholdObject(binding, this.vault, unit, root);

            this.current(abortSignal);
          }
        : undefined,
      current: () => this.current(abortSignal),
    });
  }

  private completePull(target: VaultTarget): boolean {
    return this.backupPage || target.objectId === personalLedgerObjectId || target.objectId === householdLedgerObjectId;
  }

  private clearPersonalBlocks(): void {
    if (this.personalRead) {
      this.personalRead.blocks = undefined;
    }
  }

  private updateReplicaBinding(binding: WrappingContext, registry: VaultRoster): void {
    if (this.binding !== binding || registry.phase === 'rotating') {
      this.clearPersonalBlocks();
    }

    this.binding = binding;
  }

  private async show(
    envelope: DataEnvelope | undefined,
    target: VaultTarget,
    publish = () => true,
    draft?: string,
  ): Promise<VaultObject> {
    const access = this.active(target);
    const { binding, signal: abortSignal } = access;
    const { objectId } = target;
    const read = objectId === personalLedgerObjectId ? this.personalRead : undefined;
    const current = () => {
      this.current(abortSignal);

      if (
        read &&
        (read.signal.aborted ||
          read !== this.personalRead ||
          read.binding !== binding ||
          !this.vault.isSelected(binding))
      ) {
        throw new VaultError('stale-operation');
      }
    };

    try {
      const { object: next, verified } = await (read
        ? this.readPersonalObject(access, envelope, draft, read.blocks, current)
        : this.readOtherObject(access, objectId, envelope, draft));

      current();

      if (publish()) {
        this.householdReadFailure.set(null);

        if (read && !this.generationUpdateState() && this.membershipState()?.registry.phase !== 'rotating') {
          read.blocks = verified;
        }

        const before = this.objectState();

        if (
          !sameReplicaObject(before, next) ||
          next.layout?.blocks.some((block, index) => block !== before?.layout?.blocks[index])
        ) {
          this.objectState.set(next);
        }
      }

      return next;
    } catch (error) {
      if (!abortSignal.aborted && publish()) {
        this.noteUnsupportedLedger(target, error);
        this.noteHouseholdReadFailure(target, error);
      }

      this.rejectAlternate(error, abortSignal);

      throw error;
    }
  }

  private async readOtherObject(
    { storage, id, binding }: ReturnType<VaultResource['active']>,
    objectId: string,
    envelope: DataEnvelope | undefined,
    draft?: string,
  ) {
    if (objectId !== householdLedgerObjectId) {
      const object = await openReplicaObject(binding, this.vault, objectId, envelope, draft);

      return { object, verified: undefined };
    }

    const unit = (idToRead: string) => storage.unit(id, idToRead);
    const committed = await unit(objectId);
    const object = await openHouseholdObject(binding, this.vault, unit, committed);

    if (object.household?.version === 3 || (committed?.ciphertext === envelope?.ciphertext && !draft)) {
      return { object, verified: undefined };
    }

    const pending = await storage.pending(id);

    if (pending?.householdBlocks) {
      return { object, verified: undefined };
    }

    const staged = await openHouseholdObject(binding, this.vault, unit, envelope, draft);

    return { object: staged, verified: undefined };
  }

  private async readPersonalObject(
    access: ReturnType<VaultResource['active']>,
    envelope: DataEnvelope | undefined,
    draft: string | undefined,
    previous: VerifiedPersonalBlocks | undefined,
    current: () => void,
  ) {
    const { storage, id, binding } = access;

    for (let attempt = 0; attempt < 3; attempt++) {
      current();

      const object = await openReplicaObject(binding, this.vault, personalLedgerObjectId, envelope, draft);

      try {
        const opened = await openPersonalLedgerBlocks(object, { ...access, current }, this.vault, envelope, previous);

        return opened;
      } catch (error) {
        if (!(error instanceof LedgerBlockRevisionConflict)) {
          throw error;
        }

        current();

        const latest = await storage.unit(id, personalLedgerObjectId);

        envelope = latest;
        draft = undefined;
      }
    }

    throw new VaultError('revision-conflict');
  }

  private active(target: VaultTarget) {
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
      this.vaultOwner() !== binding.ownerId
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

    const { signal: abortSignal } = this.controller;
    const id = replicaId(binding.ownerId, binding.key, binding.key.scope);

    return { storage, replica, binding, custody, view, signal: abortSignal, id };
  }

  private current(abortSignal: AbortSignal): void {
    if (
      abortSignal.aborted ||
      abortSignal !== this.controller.signal ||
      !this.vaultOwner() ||
      this.session.operationVersion() !== this.version
    ) {
      throw new VaultError('stale-operation');
    }
  }

  private readonly accountChanged = effect(() => {
    this.session.operationVersion();
    const ready = this.binding ? this.vault.isOpen(this.binding) : this.vault.ready();

    if (!this.vaultOwner() || (this.binding && !ready)) {
      this.close();
    }
  });
}

function shouldRetryVolatileSend(error: unknown): boolean {
  if (error instanceof HttpErrorResponse) {
    return (
      [401, 408, 425].includes(error.status) ||
      error.error?.error === syncNonceBudgetExhausted ||
      isTransientVaultFailure(error)
    );
  }

  return error instanceof VaultError && ['nonce-budget-exhausted', 'unlock-to-update'].includes(error.code);
}

function requireWritableObject(legacyHousehold: boolean, householdBatch: boolean, root: boolean, kind?: 'tombstone') {
  const legacyForeignWrite = legacyHousehold && (!root || kind);
  const rootDeletion = householdBatch && root && kind;

  if (legacyForeignWrite || rootDeletion) {
    throw new VaultError('unavailable');
  }
}
