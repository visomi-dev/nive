/* eslint-disable max-lines -- Membership verification, receipts, and rotation share the same signed transitions. */
import { HttpErrorResponse } from '@angular/common/http';
import { z } from 'zod';
import {
  keyDomainId,
  deviceHistoryLimit,
  membershipChange,
  type VerifiedMembership,
  membershipRecipient,
  membershipRevocationReceiptSchema,
  requireMembershipRoster,
  verifyMembershipLog,
  verifiedGrants,
  type MembershipPayload,
  verifyMembershipRecord,
  VaultError,
  type DeviceDelivery,
  type DeviceProof,
  type MembershipHead,
  type MembershipPin,
  type MembershipRecord,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  membershipCrypto,
  replicaId,
  WebCryptoDevices,
  type DeviceCustody,
  type BrowserVaultUnlock,
} from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';

import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';
import { retryAfter, retryVaultRequest, waitForVaultRetry } from '../shared/db/vault-retry';

import { rosterSchema } from './vault-contracts';
import { HouseholdRemovalUnconfirmed, membershipRemoval } from './vault-membership-removal';

export type VaultRoster = ReturnType<typeof rosterSchema.parse>;
export type CheckedMembership = { registry: VaultRoster; verified: VerifiedMembership };
export type VaultAccessView = CheckedMembership & { deviceId: string };

export const personalMembership = new WeakMap<
  AbortSignal,
  { binding: string; access: VaultAccessView; checkedAt: number }
>();

export function forgetPersonalMembership(session: AbortSignal, { ownerId, key }: WrappingContext): void {
  const cachedKey = personalMembership.get(session)?.access.registry.key;

  if (cachedKey && keyDomainId(ownerId, cachedKey) === keyDomainId(ownerId, key)) {
    personalMembership.delete(session);
  }
}

/** A signed rotation with no intervening revocation is admitted only for an exhausted budget. */
export function wasBudgetRotated({ records }: VerifiedMembership, generation: number): boolean {
  let rotating = false;

  for (const { payload } of records) {
    if (payload.change.kind === 'revoke') {
      rotating = true;
    } else if (payload.change.kind === 'rotate') {
      if (payload.key.generation === generation + 1) {
        return !rotating;
      }

      rotating = false;
    }
  }

  return false;
}

export async function checkMembership(
  registry: VaultRoster,
  ownerId: string,
  storage: IndexedDbReplicaStorage,
  expected: Omit<WrappingContext['key'], 'generation'>,
  { anchor }: { anchor?: MembershipPin } = {},
): Promise<VerifiedMembership> {
  const { verified, id, prior } = await verifyRosterMembership(registry, ownerId, storage, expected, { anchor });

  await storage.advanceMembership(id, prior, verified.head.pin);

  return verified;
}

export async function verifyRosterMembership(
  registry: VaultRoster,
  ownerId: string,
  storage: IndexedDbReplicaStorage,
  expected: Omit<WrappingContext['key'], 'generation'>,
  { anchor }: { anchor?: MembershipPin } = {},
) {
  const id = replicaId(ownerId, expected, expected.scope);
  const prior = await storage.membershipPin(id);
  let pin = prior ?? anchor;

  if (!pin) {
    const staged = await storage.bootstrapPin(id);
    const genesis = registry.membership.records[0]?.next;

    pin = staged;

    if (staged?.checkpoint !== genesis) {
      const retired = await storage.retiredBootstraps(id);

      pin = retired.find(({ checkpoint }) => checkpoint === genesis);
    }
  }

  const expectedKey = { ...expected, generation: registry.key.generation };

  if (keyDomainId(ownerId, registry.key) !== keyDomainId(ownerId, expectedKey)) {
    throw new VaultError('corrupt');
  }

  if (!pin) {
    throw new VaultError('recovery-required');
  }

  // The authenticated pin binds the genesis account even when this device belongs to another account.
  const genesisOwner = registry.household ? registry.membership.ownerId : ownerId;
  const head = await verifyMembershipLog(membershipCrypto(crypto), registry.membership, pin, genesisOwner, expectedKey);

  requireRegistryHead(head, registry, registry.membership.records, anchor);

  requireMembershipRoster(
    head,
    registry.devices
      .filter(({ revokedAt }) => !revokedAt)
      .map(({ id: deviceId, ownerId: memberOwnerId, signing, encryption }) => ({
        id: deviceId,
        ownerId: memberOwnerId,
        signing,
        encryption,
      })),
  );

  return { id, prior, verified: { head, records: registry.membership.records } };
}

function requireRegistryHead(
  head: MembershipHead,
  registry: VaultRoster,
  records: readonly MembershipRecord[],
  anchor?: MembershipPin,
): void {
  if (
    head.pin.epoch !== registry.epoch ||
    (head.rotating && registry.phase !== 'rotating') ||
    (anchor && records.every((record) => record.next !== anchor.checkpoint || record.payload.epoch !== anchor.epoch))
  ) {
    throw new VaultError('corrupt');
  }
}

export async function deliverScopeHistory(
  vault: VaultSession,
  binding: WrappingContext,
  recipient: DeviceDelivery['binding'],
  generations: readonly number[],
  unlock?: BrowserVaultUnlock,
): Promise<DeviceDelivery[]> {
  if (!generations.length) {
    return [];
  }

  if (
    generations.length > deviceHistoryLimit ||
    generations.some(
      (generation, index) =>
        generation >= binding.key.generation || (index > 0 && generation <= generations[index - 1]),
    )
  ) {
    throw new VaultError('corrupt');
  }

  return vault.withSelected(binding, async (current) => {
    const history: DeviceDelivery[] = [];
    const devices = new WebCryptoDevices(crypto);

    for (const generation of generations) {
      const delivery = await current.deliverHistory(
        { ...recipient, key: { ...recipient.key, generation } },
        devices,
        unlock,
      );

      history.push(delivery);
    }

    return history;
  });
}

export async function installScopeHistory(
  vault: VaultSession,
  binding: WrappingContext,
  custody: DeviceCustody,
  grants: Map<number, DeviceDelivery>,
  unlock?: BrowserVaultUnlock,
): Promise<void> {
  await vault.withSelected(binding, async (current) => {
    for (const [generation, delivery] of grants) {
      if (generation >= binding.key.generation) {
        continue;
      }

      const present = await current.hasHistory(delivery.binding.key);

      if (present) {
        continue;
      }

      const raw = await custody.openMembership(delivery.binding, delivery);

      try {
        await current.installHistory(delivery.binding.key, raw, unlock);
      } finally {
        raw.fill(0);
      }
    }
  });
}

export type AccessDecision =
  | {
      ids: readonly string[];
      checkpoint: string;
      householdMemberId?: string;
      lostOrStolen?: boolean;
      retrySignal?: AbortSignal;
    }
  | { budgetGeneration: number }
  | { recoveryReplacement: { oldId: string; newId: string; checkpoint: string; memberBackup?: true } };

type LocalAccess = {
  binding: WrappingContext;
  custody: DeviceCustody;
  storage: IndexedDbReplicaStorage;
  signal: AbortSignal;
};

export type MembershipOperation = LocalAccess & { id: string; retirement?: boolean };

const membershipStateSchema = rosterSchema.pick({ epoch: true, phase: true }).partial({ phase: true }).extend({
  generation: z.number().int().positive(),
});

function approvedDevice({ deviceId, ownerId, keys }: DeviceProof): VaultRoster['devices'][number] {
  return { id: deviceId, ownerId, ...keys, revokedAt: null, approvedAt: new Date().toISOString() };
}

export async function commitMembership(
  api: DatabaseHttp,
  path: string,
  {
    storage,
    id,
    signal,
    endpoint,
    custody,
    retirement,
  }: Pick<MembershipOperation, 'storage' | 'id' | 'signal'> &
    Partial<Pick<MembershipOperation, 'custody' | 'retirement'>> & { endpoint?: string },
  { registry, verified }: CheckedMembership,
  record: MembershipRecord,
): Promise<CheckedMembership> {
  const { change, previous } = record.payload;
  const head = await verifyMembershipRecord(membershipCrypto(crypto), record, verified.head);
  const prior = await storage.membershipPin(id, true);

  if (prior?.checkpoint !== previous) {
    throw new VaultError('revision-conflict');
  }

  signal.throwIfAborted();

  const request = endpoint ?? `${path}/devices/${change.kind}`;
  const fence = custody?.withCurrentBinding?.bind(custody);

  try {
    const raw = await (fence || retirement
      ? api.vault(request, record, signal, 'POST', { fence, retirement })
      : api.vault(request, record, signal));
    const { phase, roster } = acceptedMembershipRoster(head, registry, change, raw);

    signal.throwIfAborted();

    await storage.advanceMembership(id, prior, head.pin, true);

    const records = [...verified.records, record];

    return {
      registry: {
        ...registry,
        key: head.key,
        epoch: head.pin.epoch,
        phase,
        devices: roster,
        membership: { ownerId: head.ownerId, records },
      },
      verified: { head, records },
    };
  } catch (error) {
    // A Household removal may have landed even if its receipt or local pin update failed.
    const rejected =
      error instanceof HttpErrorResponse && error.status >= 400 && error.status < 500 && error.status !== 408;

    if (endpoint && !rejected) {
      throw new HouseholdRemovalUnconfirmed(error);
    }

    throw error;
  }
}

function acceptedMembershipRoster(
  head: MembershipHead,
  registry: VaultRoster,
  change: MembershipPayload['change'],
  raw: unknown,
) {
  const revocation = change.kind === 'revoke' ? membershipRevocationReceiptSchema.parse(raw) : undefined;
  const receipt = revocation ?? membershipStateSchema.parse(raw);
  const phase: 'ready' | 'rotating' = head.rotating ? 'rotating' : 'ready';
  const pending = new Set(revocation?.removalRequested);

  requireCommitReceipt(head, receipt, phase, revocation, pending);

  // Membership comes from the verified transition. The receipt only acknowledges the write and reports pending freezes.
  const devices = registry.devices.filter((device) => head.members.has(device.id));
  const roster = revocation
    ? devices.map((device) => ({ ...device, removalRequested: pending.has(device.id) }))
    : devices;

  if (change.kind === 'approve') {
    roster.push(approvedDevice(change.proof));
  }

  requireMembershipRoster(
    head,
    roster.map(({ id: deviceId, ownerId, signing, encryption }) => ({ id: deviceId, ownerId, signing, encryption })),
  );

  return { phase, roster };
}

function requireCommitReceipt(
  head: MembershipHead,
  receipt: ReturnType<typeof membershipStateSchema.parse>,
  phase: 'rotating' | 'ready',
  revocation: ReturnType<typeof membershipRevocationReceiptSchema.parse> | undefined,
  pending: ReadonlySet<string>,
): void {
  if (
    receipt.epoch !== head.pin.epoch ||
    receipt.generation !== head.key.generation ||
    (receipt.phase && receipt.phase !== phase)
  ) {
    throw new VaultError('corrupt');
  }

  const invalidRevocationReceipt =
    revocation &&
    (revocation.checkpoint !== head.pin.checkpoint ||
      pending.size !== revocation.removalRequested.length ||
      [...pending].some((deviceId) => !head.members.has(deviceId)));

  if (invalidRevocationReceipt) {
    throw new VaultError('corrupt');
  }
}

export async function matchesCurrentDevice(registry: VaultRoster, binding: WrappingContext, custody: DeviceCustody) {
  const keys = await custody.publicKeys();
  const member = registry.devices.find((row) => row.id === binding.deviceId && !row.revokedAt && !row.removalRequested);

  return (
    member?.ownerId === binding.ownerId && member.signing === keys.signing && member.encryption === keys.encryption
  );
}

export async function readVaultMembership(
  api: DatabaseHttp,
  vault: VaultSession,
  path: string,
  { binding, storage, signal, custody }: LocalAccess,
  {
    expected,
    committed,
    allowPasskey = false,
    retirement = false,
    pauseUnlock = false,
  }: {
    expected: Omit<WrappingContext['key'], 'generation'>;
    committed?: CheckedMembership;
    allowPasskey?: boolean;
    retirement?: boolean;
    pauseUnlock?: boolean;
  },
) {
  const access = await (committed ??
    fetchMembership(api, path, { binding, storage, expected, signal, retirement, pauseUnlock }));
  const { registry, verified } = access;
  const matches = await matchesCurrentDevice(registry, binding, custody);

  signal.throwIfAborted();

  if (!matches) {
    return { registry, verified };
  }

  if ('id' in access) {
    await storage.advanceMembership(access.id, access.prior, verified.head.pin);
  }

  if (registry.key.generation < binding.key.generation) {
    throw new VaultError('corrupt');
  }

  const grants = verifiedGrants(verified, binding.deviceId);
  const next = registry.key.generation === binding.key.generation ? binding : { ...binding, key: registry.key };

  if (next !== binding) {
    vault.requirePrimary(binding);
    const grant = grants.get(next.key.generation);

    if (!grant) {
      throw new VaultError('recovery-required');
    }

    if (binding.method === 'passkey-prf' && !allowPasskey) {
      throw new VaultError('unlock-to-update');
    }

    const raw = await custody.openMembership(grant.binding, grant);

    try {
      signal.throwIfAborted();

      await vault.advanceGeneration(binding, next, raw, allowPasskey);
    } finally {
      raw.fill(0);
    }
  }

  return { registry, verified, binding: next, grants };
}

async function fetchMembership(
  api: DatabaseHttp,
  path: string,
  {
    binding,
    storage,
    expected,
    signal,
    retirement,
    pauseUnlock,
  }: {
    binding: WrappingContext;
    storage: IndexedDbReplicaStorage;
    expected: Omit<WrappingContext['key'], 'generation'>;
    signal: AbortSignal;
    retirement: boolean;
    pauseUnlock: boolean;
  },
) {
  const get = () =>
    pauseUnlock
      ? api.vault(`${path}/devices`, undefined, signal, 'GET', { pauseUnlock })
      : api.vault(`${path}/devices`, undefined, signal);
  const response = await (retirement
    ? api.vault(`${path}/devices`, undefined, signal, 'GET', { retirement })
    : retryVaultRequest(get, signal, api.waitForLimit));
  const registry = rosterSchema.parse(response);
  const verified = await verifyRosterMembership(registry, binding.ownerId, storage, expected);

  return { registry, ...verified };
}

export async function updateVaultMembership(
  api: DatabaseHttp,
  path: string,
  context: MembershipOperation,
  decision: AccessDecision,
  refresh: (committed?: CheckedMembership) => Promise<CheckedMembership>,
): Promise<VaultRoster> {
  const { binding, custody, signal, retirement } = context;
  const budgetGeneration = 'budgetGeneration' in decision ? decision.budgetGeneration : undefined;
  const commit = async (current: CheckedMembership, record: MembershipRecord, endpoint?: string) => {
    const write = () => commitMembership(api, path, { ...context, endpoint }, current, record);
    const response = write().catch(async (error: unknown) => {
      if (retirement || !('ids' in decision) || !(error instanceof HttpErrorResponse) || error.status !== 429) {
        throw error;
      }

      const { retrySignal } = decision;
      const waiting = retrySignal ? AbortSignal.any([signal, retrySignal]) : signal;

      // The limiter rejected the write before it reached the vault. Recheck the same signed checkpoint on retry.
      await waitForVaultRetry(retryAfter(error), waiting).catch((failure: unknown) =>
        Promise.reject(retrySignal?.aborted ? error : failure),
      );

      return write();
    });

    let received = false;

    try {
      const receipt = await response;

      received = true;

      const updated = await refresh(receipt);

      return updated;
    } catch (error) {
      if (received) {
        if (endpoint) {
          throw new HouseholdRemovalUnconfirmed(error);
        }

        throw error;
      }

      const cause = error instanceof HouseholdRemovalUnconfirmed ? error.cause : error;

      if (retirement || !shouldRefreshMembership(cause, signal, budgetGeneration !== undefined)) {
        throw error;
      }

      // The outcome of a lost write response is unknown until a separate reconciliation read.
      const latest = await refresh().catch(() => undefined);

      if (latest) {
        const transitionRecorded = latest.verified.records.some(({ next }) => next === record.next);
        const rotationCompleted =
          !transitionRecorded &&
          record.payload.change.kind === 'rotate' &&
          latest.registry.phase === 'ready' &&
          latest.registry.key.generation >= record.payload.key.generation;

        if (transitionRecorded || rotationCompleted) {
          return latest;
        }
      }

      throw error;
    }
  };
  const rotate = async (current: CheckedMembership) => {
    // After revocation, the transactional receipt confirms the head to rotate.
    const head = current.verified.head;

    if (
      (!head.rotating && budgetGeneration !== head.key.generation) ||
      current.registry.devices.some((device) => !device.revokedAt && device.removalRequested)
    ) {
      throw new VaultError('revision-conflict');
    }

    const record = await signRotation(context, head);
    const updated = await commit(current, record);

    return updated.registry;
  };
  const initial = await refresh();
  const { registry, verified } = initial;

  if (budgetGeneration !== undefined && registry.key.generation > budgetGeneration) {
    return registry;
  }

  if ('recoveryReplacement' in decision) {
    return replaceRecovery(api, path, context, { ...initial, replacement: decision.recoveryReplacement }, refresh);
  }

  let current = initial;

  const removal = membershipRemoval(initial, decision);

  if (removal) {
    const payload = membershipChange(binding, verified.head, { kind: 'revoke', deviceIds: removal.ids });
    const record = await custody.signMembership(payload, verified.head);
    const endpoint = removal.householdMemberId
      ? `${path}/devices/household/members/${removal.householdMemberId}/remove`
      : undefined;

    const updated = await commit(initial, record, endpoint).catch((error: unknown) => {
      const reloadStatuses = endpoint ? [403] : [403, 409];

      if (
        !retirement &&
        registry.household &&
        error instanceof HttpErrorResponse &&
        reloadStatuses.includes(error.status)
      ) {
        throw Object.assign(new Error(), { code: 'vault_reload' });
      }

      throw error;
    });

    current = updated;
  } else if (registry.phase !== 'rotating' && budgetGeneration !== registry.key.generation) {
    throw new VaultError('revision-conflict');
  }

  const rotation = rotate(current);

  if (removal?.householdMemberId) {
    return rotation.catch((error: unknown) => {
      // Revocation already took effect, even if the key change did not finish.
      throw new HouseholdRemovalUnconfirmed(error);
    });
  }

  return rotation;
}

async function replaceRecovery(
  api: DatabaseHttp,
  path: string,
  context: MembershipOperation,
  {
    registry,
    verified,
    replacement,
  }: CheckedMembership & {
    replacement: Extract<AccessDecision, { recoveryReplacement: unknown }>['recoveryReplacement'];
  },
  refresh: () => Promise<CheckedMembership>,
) {
  const { binding, custody, signal } = context;

  if (replacement.checkpoint !== verified.head.pin.checkpoint || registry.phase !== 'ready') {
    throw new VaultError('revision-conflict');
  }

  const deviceIds = replacementIds(binding, verified.head, replacement);
  const payload = membershipChange(binding, verified.head, { kind: 'revoke', deviceIds });
  const revoke = await custody.signMembership(payload, verified.head);
  const revoked = await verifyMembershipRecord(membershipCrypto(crypto), revoke, verified.head);
  const rotate = await signRotation(context, revoked);

  signal.throwIfAborted();

  const write = await api.vault(`${path}/devices/replace-recovery`, { revoke, rotate }, signal).then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  signal.throwIfAborted();

  const latest = await refresh();
  const backup = latest.registry.devices.find(({ id, revokedAt }) => id === replacement.newId && !revokedAt);

  if (
    [revoke, rotate].every(({ next }) => latest.verified.records.some((record) => record.next === next)) &&
    latest.registry.phase === 'ready' &&
    backup &&
    (replacement.memberBackup ?? backup.recoveryCopyAvailable)
  ) {
    return latest.registry;
  }

  throw write.ok ? new VaultError('revision-conflict') : write.error;
}

async function signRotation({ binding, custody, signal }: MembershipOperation, head: MembershipHead) {
  const key = { ...head.key, generation: head.key.generation + 1 };
  const devices = new WebCryptoDevices(crypto);
  const cryptography = membershipCrypto(crypto);
  const raw = crypto.getRandomValues(new Uint8Array(32));

  try {
    const recipients = await Promise.all(
      [...head.members.values()].map(({ challenge }) => membershipRecipient(cryptography, challenge, key)),
    );
    const deliveries = await devices.sealBatch(raw, recipients, () => signal.throwIfAborted());

    const payload = membershipChange(binding, head, { kind: 'rotate', deliveries });

    const record = await custody.signMembership(payload, head);

    return record;
  } finally {
    raw.fill(0);
  }
}

function replacementIds(
  binding: WrappingContext,
  head: MembershipHead,
  { oldId, newId, memberBackup }: { oldId: string; newId: string; memberBackup?: true },
): string[] {
  const oldBackup = head.members.get(oldId);
  const newBackup = head.members.get(newId);

  if (
    head.rotating ||
    oldId === newId ||
    oldBackup?.memberKind !== 'recovery' ||
    newBackup?.memberKind !== 'recovery' ||
    oldBackup.challenge.ownerId !== newBackup.challenge.ownerId ||
    (!memberBackup && oldBackup.challenge.ownerId !== binding.ownerId)
  ) {
    throw new VaultError('revision-conflict');
  }

  return [oldId];
}

function shouldRefreshMembership(error: unknown, signal: AbortSignal, budgetRotation: boolean): boolean {
  if (signal.aborted || error instanceof VaultError) {
    return false;
  }

  if (!(error instanceof HttpErrorResponse)) {
    return true;
  }

  if (budgetRotation && error.status === 409) {
    return ['device_state_conflict', 'rotation_not_required'].includes(error.error?.error);
  }

  return error.status < 400 || error.status >= 500 || error.status === 408;
}

export async function refreshWhileOnline(refresh: () => Promise<unknown>, localPin = false): Promise<void> {
  try {
    await refresh();
  } catch (error) {
    if (!(error instanceof HttpErrorResponse) || (error.status !== 0 && !(localPin && error.status === 429))) {
      throw error;
    }
  }
}

export { membershipChange, verifiedGrants, verifiedSigningKey, type VerifiedMembership } from '@visomi-stack/shared-db';
