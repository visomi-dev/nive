import { HttpErrorResponse } from '@angular/common/http';
import { deviceHistoryLimit, syncWriteMembers, VaultError, type WrappingContext } from '@visomi-stack/shared-db';
import type { PendingWrite, SyncObjectWrite } from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage, IndexedDbVaultStorage } from '@visomi-stack/web-frontend-db/storage';

import { isTransientVaultFailure } from '../shared/db/vault-retry';

import type { AccessDecision, CheckedMembership } from './example-membership';
import { removeRetiredReviewCopies } from './kept-change-storage';
import { deviceDraftDigest, personalVaultDraftKey } from './personal-vault-draft';
import type { DeviceDraftConsent } from './vault-pin-recovery';
import type { VaultWriteConflict } from './vault-transport';

type Receipt = Extract<Awaited<ReturnType<IndexedDbVaultStorage['pinReplacement']>>, { status: 'committed' }>;
type PendingEntry = NonNullable<Awaited<ReturnType<IndexedDbReplicaStorage['pendingEntry']>>>;
type ReplicaPosition = Awaited<ReturnType<IndexedDbReplicaStorage['pin']>>;

export type RetirementDraftConsent = DeviceDraftConsent & { deviceId: string };
export type PinRetirementDeferral =
  | { reason: 'history-limit' | 'primary-required' | 'retry' }
  | { reason: 'draft-consent-required'; consent: RetirementDraftConsent };

export type PinRetirementStorage = Pick<IndexedDbVaultStorage, 'pinReplacement' | 'advancePinRetirements'>;

type RetirementOptions = {
  vault: PinRetirementStorage;
  storage: IndexedDbReplicaStorage;
  binding: WrappingContext;
  id: string;
  signal: AbortSignal;
  current: () => void;
  pull: () => Promise<void>;
  synchronize: () => Promise<void>;
  flush: () => Promise<void>;
  openEnvelope: (envelope: ReturnType<typeof syncWriteMembers>[number]['envelope']) => Promise<string>;
  prepare: (objects: readonly SyncObjectWrite[], householdBlocks: boolean) => Promise<PendingWrite>;
  replace: (operationId: string, write: PendingWrite) => Promise<void>;
  onConflict: (conflict: VaultWriteConflict) => void;
  changeAccess: (decision: AccessDecision) => Promise<CheckedMembership>;
  refresh: () => Promise<CheckedMembership>;
  primary: () => boolean;
  consent?: RetirementDraftConsent;
};

export async function resumePinRetirement(options: RetirementOptions, membership: CheckedMembership) {
  const { binding, storage, id } = options;
  const receipt = await readReceipt(options);
  let reviewOperation: string | undefined;

  if (membership.registry.phase === 'ready') {
    const pending = await (receipt && storage.pending(id));

    if (pending && pending.authorization.deviceId !== binding.deviceId) {
      await options.pull();

      const reviewing = await accountForPending(options, membership.verified.head.pin.epoch);

      if (reviewing) {
        reviewOperation = pending.operationId;
      }
    }

    if (!reviewOperation) {
      await options.synchronize();
    }
  }

  const deferred = await (receipt ? finishRetirement(options, membership, receipt, reviewOperation) : undefined);

  return { reviewing: reviewOperation !== undefined, deferred };
}

async function readReceipt({ vault, binding }: RetirementOptions): Promise<Receipt | undefined> {
  const receipt = await vault.pinReplacement(binding.ownerId, binding.key);

  return receipt?.status === 'committed' && receipt.recipient.deviceId === binding.deviceId ? receipt : undefined;
}

async function finishRetirement(
  options: RetirementOptions,
  membership: CheckedMembership,
  receipt: Receipt,
  reviewOperation: string | undefined,
): Promise<PinRetirementDeferral | undefined> {
  let current = membership;
  let expected: Receipt | undefined = receipt;

  for (let attempt = 0; attempt < 3 && expected; attempt++) {
    const prior = current.verified.head.pin.checkpoint;
    const phase = current.registry.phase;

    try {
      const deferred = await retireDevices(options, expected, current, reviewOperation);

      return deferred;
    } catch (error) {
      if (error instanceof VaultError && error.code === 'primary-required') {
        return { reason: 'primary-required' };
      }

      if (!retirementCanRetry(error)) {
        throw error;
      }

      // A denial can be scoped to the mutation. A fresh authenticated roster read still handles actual revocation.
      const refreshed = await options.refresh().catch((failure: unknown) => {
        if (retirementCanRetry(failure) && !(failure instanceof HttpErrorResponse && failure.status === 403)) {
          return undefined;
        }

        throw failure;
      });

      if (!refreshed) {
        break;
      }

      if (
        !isRetirementRace(error) &&
        refreshed.registry.phase === phase &&
        refreshed.verified.head.pin.checkpoint === prior
      ) {
        return { reason: 'retry' };
      }

      current = refreshed;

      const latest = await readReceipt(options);

      expected = latest;
    }
  }

  return expected ? { reason: 'retry' } : undefined;
}

function isRetirementRace(error: unknown): boolean {
  return error instanceof VaultError
    ? error.code === 'revision-conflict'
    : error instanceof HttpErrorResponse && error.status === 409;
}

function retirementCanRetry(error: unknown): boolean {
  return (
    isRetirementRace(error) ||
    isTransientVaultFailure(error) ||
    (error instanceof HttpErrorResponse && [403, 408].includes(error.status)) ||
    (error instanceof VaultError && error.code === 'unavailable')
  );
}

async function retireDevices(
  options: RetirementOptions,
  receipt: Receipt,
  membership: CheckedMembership,
  reviewOperation: string | undefined,
): Promise<PinRetirementDeferral | undefined> {
  const { vault, signal, current } = options;
  const { registry, verified } = membership;

  if (registry.phase === 'rotating') {
    return resumeRotation(options, receipt, membership);
  }

  const plan = retirementsAt(receipt, membership);

  if (receipt.retirements.length) {
    // Also finish local cleanup when the previous PIN replacement closed immediately after swapping keys.
    await removeRetiredReviewCopies(
      options.storage,
      options.id,
      receipt.retirements.map(({ deviceId }) => deviceId),
    ).catch(() => undefined);
  }

  const pending = await options.storage.pending(options.id);

  // Ordinary writes were given their usual opportunity to flush. Preserve any still pending.
  if (pending && pending.operationId !== reviewOperation) {
    return;
  }

  const deferred = await discardConsentedDraft(receipt, options);

  if (deferred) {
    return deferred;
  }

  if (!plan.active.length) {
    await clearRetirements(receipt, membership, options);

    return;
  }

  if (!options.primary()) {
    return { reason: 'primary-required' };
  }

  // The roster omits the current generation from history. Rotation can add it to the next enrollment's grants.
  if ((registry.history?.length ?? 0) >= deviceHistoryLimit) {
    return { reason: 'history-limit' };
  }

  current();

  const started = await (receipt.pendingAccounted
    ? receipt
    : vault.advancePinRetirements({ expected: receipt, finished: new Set(), signal }));
  const rotated = await options.changeAccess({ ids: plan.active, checkpoint: verified.head.pin.checkpoint });

  await clearRetirements(started, rotated, options);

  return undefined;
}

async function resumeRotation(
  options: RetirementOptions,
  receipt: Receipt,
  { verified }: CheckedMembership,
): Promise<PinRetirementDeferral | undefined> {
  const last = verified.records.at(-1)?.payload;

  if (!receipt.pendingAccounted || last?.change.kind !== 'revoke') {
    return;
  }

  const retired = new Set(receipt.retirements.map(({ deviceId }) => deviceId));
  const signer = verified.head.members.get(last.signer);

  if (signer?.challenge.ownerId !== options.binding.ownerId || last.change.deviceIds.some((id) => !retired.has(id))) {
    return;
  }

  if (!options.primary()) {
    return { reason: 'primary-required' };
  }

  const rotated = await options.changeAccess({ ids: [], checkpoint: verified.head.pin.checkpoint });

  await clearRetirements(receipt, rotated, options);

  return undefined;
}

async function discardConsentedDraft(
  { draft }: Receipt,
  { storage, id, current, consent }: RetirementOptions,
): Promise<PinRetirementDeferral | undefined> {
  if (!draft) {
    return;
  }

  const key = personalVaultDraftKey(id, draft.deviceId);
  const envelope = await storage.localDraft(key);

  if (!envelope) {
    return;
  }

  const digest = await deviceDraftDigest(envelope);

  if (!digest) {
    throw new VaultError('corrupt');
  }

  const approved = consent?.deviceId === draft.deviceId && consent.discardDeviceDraft === digest;

  if (digest !== draft.digest && !approved) {
    return { reason: 'draft-consent-required', consent: { deviceId: draft.deviceId, discardDeviceDraft: digest } };
  }

  await storage.saveLocalDraft(key, envelope, undefined, current, id);

  return undefined;
}

async function accountForPending(options: RetirementOptions, membershipEpoch: number) {
  const { storage, id, binding, current, flush, onConflict } = options;
  const entry = await storage.pendingEntry(id);

  current();

  if (!entry) {
    return false;
  }

  const { value } = entry;

  if (entry.seen && !entry.needsRebase) {
    await storage.acknowledged(id, value.operationId);

    return false;
  }

  if (value.authorization.deviceId === binding.deviceId) {
    return false;
  }

  const pin = await storage.pin(id);
  const unpublished = provenUnpublished(entry, pin, membershipEpoch);

  if (unpublished) {
    try {
      await repreparePending(options, value);
    } catch (error) {
      if (!(error instanceof VaultError) || !['revision-conflict', 'unsupported-version'].includes(error.code)) {
        throw error;
      }

      onConflict({ operationId: value.operationId });

      return true;
    }

    // Finish the new signed write before changing the epoch. A lost response leaves it in the normal outbox.
    await flush();

    return false;
  }

  onConflict({ operationId: value.operationId, outcomeUnknown: true });

  return true;
}

function provenUnpublished(entry: PendingEntry, pin: ReplicaPosition, membershipEpoch: number): boolean {
  const { head, authorization } = entry.value;

  if (entry.seen || entry.needsRebase || entry.observed) {
    return false;
  }

  if (pin.epoch < membershipEpoch || membershipEpoch <= authorization.epoch) {
    return false;
  }

  // Authenticated history either passed the only position where the operation could land, or
  // ended at its original base. The signed membership change prevents any further old-epoch commit.
  return pin.cursor > head.cursor || (pin.cursor === head.cursor && pin.checkpoint === head.checkpoint);
}

async function repreparePending(options: RetirementOptions, value: PendingWrite) {
  const objects: SyncObjectWrite[] = [];

  for (const { envelope, expectedRevision } of syncWriteMembers(value)) {
    const { objectId, kind } = envelope.context;
    const localRevision = await options.storage.revision(options.id, objectId);

    if (localRevision !== expectedRevision || (kind !== 'record' && kind !== 'tombstone')) {
      throw new VaultError('revision-conflict');
    }

    const text = await options.openEnvelope(envelope);

    options.current();
    objects.push({ objectId, kind: kind === 'tombstone' ? kind : undefined, text, expectedRevision });
  }

  const prepared = await options.prepare(objects, value.householdBlocks === true);

  await options.replace(value.operationId, prepared);
}

function retirementsAt(receipt: Receipt, { registry, verified: { head } }: CheckedMembership) {
  const active: string[] = [];
  const finished = new Set<string>();

  for (const { deviceId, approvalEpoch } of receipt.retirements) {
    const member = head.members.get(deviceId);
    const approvalPassed = approvalEpoch !== undefined && approvalEpoch <= head.pin.epoch;

    if (member) {
      if (
        member.memberKind !== 'device' ||
        member.challenge.ownerId !== receipt.recipient.ownerId ||
        deviceId === receipt.recipient.deviceId
      ) {
        throw new VaultError('corrupt');
      }

      active.push(deviceId);
    } else if (registry.phase === 'ready' && (head.previouslyEnrolled.has(deviceId) || approvalPassed)) {
      finished.add(deviceId);
    }
  }

  return { active, finished };
}

async function clearRetirements(
  receipt: Receipt,
  membership: CheckedMembership,
  { vault, signal }: Pick<RetirementOptions, 'vault' | 'signal'>,
) {
  const { finished } = retirementsAt(receipt, membership);

  if (finished.size) {
    await vault.advancePinRetirements({ expected: receipt, finished, signal });
  }
}
