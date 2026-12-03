import { HttpErrorResponse } from '@angular/common/http';
import { z } from 'zod';
import {
  keyDomainId,
  membershipRecipient,
  membershipRevocationReceiptSchema,
  requireMembershipRoster,
  verifyMembershipLog,
  verifyMembershipRecord,
  VaultError,
  type DeviceDelivery,
  type DeviceProof,
  type MembershipHead,
  type MembershipPayload,
  type MembershipPin,
  type MembershipRecord,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { membershipCrypto, replicaId, WebCryptoDevices } from '@visomi-stack/web-frontend-db';
import type { DeviceCustody } from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';

import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { rosterSchema } from './example-contracts';

export type ExampleRoster = ReturnType<typeof rosterSchema.parse>;
export type VerifiedMembership = { head: MembershipHead; records: readonly MembershipRecord[] };
export type CheckedMembership = { registry: ExampleRoster; verified?: VerifiedMembership };
export type VaultAccessView = CheckedMembership & { deviceId: string };

export async function checkMembership(
  registry: ExampleRoster,
  ownerId: string,
  storage: IndexedDbReplicaStorage,
  expected: Omit<WrappingContext['key'], 'generation'>,
  { anchor, legacyGeneration = 1 }: { anchor?: MembershipPin; legacyGeneration?: number } = {},
): Promise<VerifiedMembership | undefined> {
  const id = replicaId(ownerId, expected, expected.scope);
  const prior = await storage.membershipPin(id);
  const pin = await (prior ?? anchor ?? (registry.membership && storage.bootstrapPin(id)));
  const expectedKey = { ...expected, generation: registry.key.generation };

  if (keyDomainId(ownerId, registry.key) !== keyDomainId(ownerId, expectedKey)) {
    throw new VaultError('corrupt');
  }

  if (!registry.membership && !pin && registry.key.generation === legacyGeneration) {
    return;
  }

  if (!registry.membership || !pin) {
    throw new VaultError('recovery-required');
  }

  const head = await verifyMembershipLog(membershipCrypto(crypto), registry.membership, pin, ownerId, expectedKey);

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

  await storage.advanceMembership(id, prior, head.pin);

  return { head, records: registry.membership.records };
}

function requireRegistryHead(
  head: MembershipHead,
  registry: ExampleRoster,
  records: readonly MembershipRecord[],
  anchor?: MembershipPin,
): void {
  if (
    head.pin.epoch !== registry.epoch ||
    (head.rotating && registry.phase !== 'rotating') ||
    (anchor && records.every((record) => !(record.next === anchor.checkpoint && record.payload.epoch === anchor.epoch)))
  ) {
    throw new VaultError('corrupt');
  }
}

export function membershipChange(
  binding: WrappingContext,
  head: MembershipHead,
  change: MembershipPayload['change'],
): MembershipPayload {
  return {
    ownerId: head.ownerId,
    signer: binding.deviceId,
    key: { ...head.key, generation: head.key.generation + Number(change.kind === 'rotate') },
    epoch: head.pin.epoch + 1,
    previous: head.pin.checkpoint,
    change,
  };
}

export function verifiedGrants(membership: VerifiedMembership, deviceId: string): Map<number, DeviceDelivery> {
  if (!membership.head.members.has(deviceId)) {
    throw new VaultError('recovery-required');
  }

  const grants = new Map<number, DeviceDelivery>();

  for (const {
    payload: { change },
  } of membership.records) {
    if (change.kind === 'approve' && change.proof.deviceId === deviceId) {
      for (const grant of [change.delivery, ...(change.history ?? [])]) {
        grants.set(grant.binding.key.generation, grant);
      }
    } else if (change.kind === 'rotate') {
      const grant = change.deliveries.find(({ binding }) => binding.deviceId === deviceId);

      if (grant) {
        grants.set(grant.binding.key.generation, grant);
      }
    }
  }

  return grants;
}

export function verifiedSigningKey(membership: VerifiedMembership, deviceId: string): string | undefined {
  for (const {
    payload: { change },
  } of membership.records) {
    if ((change.kind === 'approve' || change.kind === 'bootstrap') && change.proof.deviceId === deviceId) {
      return change.proof.keys.signing;
    }

    if (change.kind === 'upgrade') {
      const member = change.members.find(({ challenge }) => challenge.deviceId === deviceId);

      if (member) {
        return member.challenge.keys.signing;
      }
    }
  }

  return undefined;
}

export async function deliverScopeHistory(
  vault: VaultSession,
  binding: WrappingContext,
  recipient: DeviceDelivery['binding'],
  generations: readonly number[],
): Promise<DeviceDelivery[]> {
  if (!generations.length) {
    return [];
  }

  if (
    generations.length > 64 ||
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
      const delivery = await current.deliverHistory({ ...recipient, key: { ...recipient.key, generation } }, devices);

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
        await current.installHistory(delivery.binding.key, raw);
      } finally {
        raw.fill(0);
      }
    }
  });
}

export type AccessDecision =
  | { kind: 'secure'; ids: readonly string[]; checkpoint: string }
  | { kind: 'upgrade'; roster: ExampleRoster; recoveryIds: readonly string[] };

type LocalAccess = {
  binding: WrappingContext;
  custody: DeviceCustody;
  storage: IndexedDbReplicaStorage;
  signal: AbortSignal;
};

export type MembershipOperation = LocalAccess & { id: string };

const membershipStateSchema = rosterSchema.pick({ epoch: true, phase: true }).partial({ phase: true }).extend({
  generation: z.number().int().positive(),
});

export function recordLegacyApproval(registry: ExampleRoster, proof: DeviceProof, raw: unknown): ExampleRoster {
  const receipt = membershipStateSchema.parse(raw);

  if (receipt.generation !== registry.key.generation || receipt.epoch !== registry.epoch + 1) {
    throw new VaultError('corrupt');
  }

  return { ...registry, epoch: receipt.epoch, devices: [...registry.devices, approvedDevice(proof)] };
}

function approvedDevice({ deviceId, ownerId, keys }: DeviceProof): ExampleRoster['devices'][number] {
  return { id: deviceId, ownerId, ...keys, revokedAt: null, approvedAt: new Date().toISOString() };
}

export async function commitMembership(
  api: DatabaseHttp,
  path: string,
  { storage, id, signal }: Pick<MembershipOperation, 'storage' | 'id' | 'signal'>,
  { registry, verified }: CheckedMembership,
  record: MembershipRecord,
): Promise<CheckedMembership> {
  const { change, previous } = record.payload;
  const head = await verifyMembershipRecord(membershipCrypto(crypto), record, verified?.head);
  const prior = await storage.membershipPin(id);

  if ((prior?.checkpoint ?? null) !== previous) {
    throw new VaultError('revision-conflict');
  }

  signal.throwIfAborted();

  const raw = await api.vault(`${path}/devices/${change.kind}`, record, signal);
  const { phase, roster } = acceptedMembershipRoster(head, registry, change, raw);

  signal.throwIfAborted();

  await storage.advanceMembership(id, prior, head.pin);

  const records = [...(verified?.records ?? []), record];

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
}

function acceptedMembershipRoster(
  head: MembershipHead,
  registry: ExampleRoster,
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

export async function matchesCurrentDevice(registry: ExampleRoster, binding: WrappingContext, custody: DeviceCustody) {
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
  }: { expected: Omit<WrappingContext['key'], 'generation'>; committed?: CheckedMembership; allowPasskey?: boolean },
) {
  const { registry, verified } = await (committed ??
    fetchMembership(api, path, { binding, storage, expected, signal }));
  const matches = await matchesCurrentDevice(registry, binding, custody);

  signal.throwIfAborted();

  if (!matches) {
    return { registry, verified };
  }

  if (registry.key.generation < binding.key.generation) {
    throw new VaultError('corrupt');
  }

  if (!verified) {
    return { registry, verified, binding };
  }

  const grants = verifiedGrants(verified, binding.deviceId);
  const next = registry.key.generation === binding.key.generation ? binding : { ...binding, key: registry.key };

  if (next !== binding) {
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
  }: {
    binding: WrappingContext;
    storage: IndexedDbReplicaStorage;
    expected: Omit<WrappingContext['key'], 'generation'>;
    signal: AbortSignal;
  },
): Promise<CheckedMembership> {
  const response = await api.vault(`${path}/devices`, undefined, signal);
  const registry = rosterSchema.parse(response);
  const verified = await checkMembership(registry, binding.ownerId, storage, expected, {
    legacyGeneration: binding.key.generation,
  });

  return { registry, verified };
}

export async function updateVaultMembership(
  api: DatabaseHttp,
  path: string,
  context: MembershipOperation,
  decision: AccessDecision,
  refresh: (committed?: CheckedMembership) => Promise<CheckedMembership>,
): Promise<ExampleRoster> {
  const { binding, custody, signal } = context;
  const commit = (current: CheckedMembership, record: MembershipRecord) =>
    commitMembership(api, path, context, current, record).then(refresh, async (error: unknown) => {
      const rejected =
        error instanceof HttpErrorResponse && error.status >= 400 && error.status < 500 && error.status !== 408;

      if (signal.aborted || error instanceof VaultError || rejected) {
        throw error;
      }

      // The outcome of a lost write response is unknown until a separate reconciliation read.
      const latest = await refresh().catch(() => undefined);

      if (latest?.verified) {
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
    });
  const initial = await refresh();
  const { registry, verified } = initial;

  if (decision.kind === 'upgrade') {
    if (
      verified ||
      registry.epoch !== decision.roster.epoch ||
      registry.key.generation !== decision.roster.key.generation
    ) {
      throw new VaultError('revision-conflict');
    }

    const members = decision.roster.devices
      .filter(({ revokedAt }) => !revokedAt)
      .map(({ id, ownerId, signing, encryption, legacyChallenge }) => {
        if (
          legacyChallenge?.deviceId !== id ||
          legacyChallenge.ownerId !== ownerId ||
          legacyChallenge.keys.signing !== signing ||
          legacyChallenge.keys.encryption !== encryption
        ) {
          throw new VaultError('corrupt');
        }

        return {
          challenge: legacyChallenge,
          memberKind: decision.recoveryIds.includes(id) ? ('recovery' as const) : ('device' as const),
        };
      });
    const upgrade = await custody.signMembership({
      ownerId: binding.ownerId,
      signer: binding.deviceId,
      key: binding.key,
      epoch: registry.epoch + 1,
      previous: null,
      change: { kind: 'upgrade', members, requiresRotation: decision.roster.phase === 'rotating' },
    });

    const updated = await commit(initial, upgrade);

    return updated.registry;
  }

  if (!verified || (decision.ids.length && decision.checkpoint !== verified.head.pin.checkpoint)) {
    throw new VaultError('revision-conflict');
  }

  let current = initial;

  if (decision.ids.length) {
    const recovery = [...verified.head.members]
      .filter(([, member]) => member.memberKind === 'recovery')
      .map(([id]) => id);
    const deviceIds = [...new Set([...decision.ids, ...recovery])].sort();
    const payload = membershipChange(binding, verified.head, { kind: 'revoke', deviceIds });
    const record = await custody.signMembership(payload, verified.head);

    const updated = await commit(initial, record);

    current = updated;
  } else if (registry.phase !== 'rotating') {
    throw new VaultError('revision-conflict');
  }

  // A standalone rotation reads the roster. After revocation, its transactional receipt confirms the new head.
  const head = current.verified?.head;

  if (!head?.rotating || current.registry.devices.some((device) => !device.revokedAt && device.removalRequested)) {
    throw new VaultError('revision-conflict');
  }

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

    const updated = await commit(current, record);

    return updated.registry;
  } finally {
    raw.fill(0);
  }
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
