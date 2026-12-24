import {
  CryptoContractError,
  deviceHistoryLimit,
  keyDomainId,
  syncWriteMembers,
  VaultError,
  verifiedGrants,
  wrappingAad,
  type WrappedKey,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  checkRecoveryWords,
  createPinMethodId,
  DeviceCustody,
  isVaultPin,
  PinUnlock,
  replicaId,
  WebCryptoCipher,
  WebCryptoDevices,
} from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage, IndexedDbVaultStorage } from '@visomi-stack/web-frontend-db/storage';

import type { DatabaseHttp } from '../shared/db/http';

import { verifyRosterMembership } from './example-membership';
import { requestPairingProof } from './example-pairing-proof';
import {
  readRecoveryWords,
  recoverCheckpointApproval,
  RecoveryWordsRejected,
  requireRecoveryGeneration,
  verifyRecoveryIdentity,
} from './example-vault-recovery';
import { deviceDraftDigest, personalVaultDraftKey } from './personal-vault-draft';
import { rosterSchema, vaultLocalKey, vaultPrivatePath, vaultTargetSchema, type VaultTarget } from './vault-contracts';

type RecoveryOptions = {
  api: Pick<DatabaseHttp, 'vault'>;
  vault: IndexedDbVaultStorage;
  replica: IndexedDbReplicaStorage;
  ownerId: string;
  target: VaultTarget;
  origin: string;
  signal: AbortSignal;
};
type Authority = Awaited<ReturnType<typeof readRecoveryWords>>;
type PinReplacement = NonNullable<Awaited<ReturnType<IndexedDbVaultStorage['pinReplacement']>>>;
type StagedPin = Extract<PinReplacement, { status: 'staged' }>;
type Completed = Extract<PinReplacement, { status: 'committed' }> & { passkeyRemoved: boolean };
export type DeviceDraftConsent = { discardDeviceDraft: string };

export class VaultPinRecoveryLimit extends VaultError {
  constructor(readonly limit: 'devices' | 'history') {
    super('quota');
  }
}

type Blocked = {
  status: 'blocked';
  reason: 'device-draft';
  draftConsent: DeviceDraftConsent;
  pendingGenerations: readonly number[];
};
type CurrentPin = { status: 'current-pin' };
type Ready = {
  status: 'ready';
  pendingGenerations: readonly number[];
  commit: (pin: Uint8Array) => Promise<Completed | Blocked | CurrentPin>;
  cancel: () => void;
};

/** One selected enrollment, using open stores so preflight never creates a database. */
export async function preflightVaultPin(
  options: RecoveryOptions,
  words: string,
  consent?: DeviceDraftConsent,
): Promise<Ready | Blocked> {
  const { vault, ownerId, origin } = options;
  const target = vaultTargetSchema.parse(options.target);
  const key = vaultLocalKey(target);
  const path = vaultPrivatePath(target);
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, lifetime.signal, AbortSignal.timeout(300_000)]);
  const [previous, stage] = await Promise.all([vault.getLatestKey(ownerId, key), vault.pinReplacement(ownerId, key)]);

  signal.throwIfAborted();

  if (previous?.context.origin !== origin) {
    throw new VaultError('recovery-required');
  }

  const matchesPrevious =
    stage?.status === 'staged' &&
    stage.previousSalt === previous.salt &&
    wrappingAad(stage.previous) === wrappingAad(previous.context);
  const context = {
    ownerId,
    origin,
    key,
    preferredRecoveryDeviceId: matchesPrevious ? stage.recoveryDeviceId : undefined,
  };
  const selected = {
    ...options,
    key,
    path,
    signal,
    previous,
    expected: stage,
    draftConsent: consent?.discardDeviceDraft,
  };
  const authority = await readAuthority(options.api, path, context, words, signal);
  const resume = matchesPrevious && stage.recoveryDeviceId === authority.recipient.deviceId ? stage : undefined;
  const check = await inspectRecovery(selected, authority, resume?.recipient);

  if (check.blocked) {
    return check.blocked;
  }

  return prepareCommit(selected, authority, check.pendingGenerations, lifetime, resume);
}

export async function pendingVaultPinRetirements({
  vault,
  ownerId,
  target,
}: Pick<RecoveryOptions, 'vault' | 'ownerId' | 'target'>) {
  const state = await vault.pinReplacement(ownerId, vaultLocalKey(vaultTargetSchema.parse(target)));

  return state?.retirements.map(({ deviceId }) => deviceId) ?? [];
}

async function readAuthority(
  api: RecoveryOptions['api'],
  path: string,
  context: Parameters<typeof readRecoveryWords>[2],
  words: string,
  signal: AbortSignal,
) {
  const checked = checkRecoveryWords(words);

  if (checked.kind !== 'valid') {
    throw new RecoveryWordsRejected();
  }

  return readRecoveryWords(api, path, context, checked.normalized, signal);
}

type Selected = RecoveryOptions & {
  key: ReturnType<typeof vaultLocalKey>;
  path: string;
  previous: WrappedKey;
  expected: PinReplacement | undefined;
  draftConsent?: string;
};

async function inspectRecovery(selected: Selected, authority: Authority, recipient?: WrappingContext) {
  const { api, path, key, ownerId, replica, previous, signal } = selected;
  const id = replicaId(ownerId, key, key.scope);
  const [raw, pending, control, draft] = await Promise.all([
    api.vault(`${path}/devices`, undefined, signal),
    replica.pending(id),
    replica.pin(id),
    replica.localDraft(personalVaultDraftKey(id, previous.context.deviceId)),
  ]);
  const registry = rosterSchema.parse(raw);
  const { verified } = await verifyRosterMembership(registry, ownerId, replica, key, { anchor: authority.pin });

  signal.throwIfAborted();
  requireRecoveryGeneration(authority, registry);

  const { head } = verified;
  const generation = head.key.generation;

  if (
    registry.phase !== 'ready' ||
    generation < Math.max(control.generation, previous.context.key.generation) ||
    head.pin.epoch < control.epoch
  ) {
    throw new VaultError('recovery-required');
  }

  await verifyRecoveryIdentity(verified, authority);

  const pendingWrites = pending ? syncWriteMembers(pending) : [];

  if (
    pendingWrites.some(
      ({ envelope }) =>
        keyDomainId(ownerId, envelope.context.key) !==
        keyDomainId(ownerId, { ...key, generation: envelope.context.key.generation }),
    )
  ) {
    throw new VaultError('corrupt');
  }

  const pendingGenerations = [...new Set(pendingWrites.map(({ envelope }) => envelope.context.key.generation))].sort(
    (left, right) => left - right,
  );
  const history = [
    ...new Set([...(registry.history ?? []), ...pendingGenerations.filter((value) => value !== generation)]),
  ].sort((left, right) => left - right);
  const enrolled = Boolean(recipient && head.members.has(recipient.deviceId));
  const roster = {
    epoch: head.pin.epoch,
    enrolled: head.previouslyEnrolled,
    devices: new Set(
      [...head.members]
        .filter(([, member]) => member.memberKind === 'device' && member.challenge.ownerId === ownerId)
        .map(([deviceId]) => deviceId),
    ),
  };

  if (history.length > deviceHistoryLimit) {
    throw new VaultPinRecoveryLimit('history');
  }

  if (!enrolled && head.members.size >= 64) {
    throw new VaultPinRecoveryLimit('devices');
  }

  if (history.some((value) => value >= generation)) {
    throw new VaultError('corrupt');
  }

  await verifyRecoveryGrants(verified, authority, [...history, generation], signal);

  const draftDigest = await deviceDraftDigest(draft);
  const blocked: Blocked | undefined =
    draftDigest && selected.draftConsent !== draftDigest
      ? {
          status: 'blocked',
          reason: 'device-draft',
          draftConsent: { discardDeviceDraft: draftDigest },
          pendingGenerations,
        }
      : undefined;

  return { id, verified, enrolled, history, pendingGenerations, blocked, roster, draftDigest };
}

async function verifyRecoveryGrants(
  membership: Awaited<ReturnType<typeof verifyRosterMembership>>['verified'],
  authority: Authority,
  generations: readonly number[],
  signal: AbortSignal,
) {
  const grants = verifiedGrants(membership, authority.recipient.deviceId);
  const devices = new WebCryptoDevices(crypto);

  for (const generation of generations) {
    signal.throwIfAborted();
    const grant = grants.get(generation);

    if (!grant) {
      throw new VaultError('recovery-required');
    }

    const raw = await devices.open(authority.identity.encryption.privateKey, grant.binding, grant);

    raw.fill(0);
  }

  signal.throwIfAborted();
}

function prepareCommit(
  selected: Selected,
  recovered: Authority,
  pendingGenerations: readonly number[],
  lifetime: AbortController,
  staged?: StagedPin,
): Ready {
  const { signal } = selected;
  let authority: Authority | undefined = recovered;
  let started = false;
  const clear = () => {
    authority = undefined;
  };

  signal.addEventListener('abort', clear, { once: true });

  return {
    status: 'ready',
    pendingGenerations,
    cancel: () => lifetime.abort(),
    commit: async (pin) => {
      if (!authority || signal.aborted || started) {
        pin.fill(0);

        throw new VaultError('cancelled');
      }

      started = true;
      const authorized = authority;

      clear();

      try {
        const result = await commitReplacement(selected, authorized, pin, staged);

        return result;
      } finally {
        pin.fill(0);
        lifetime.abort();
      }
    },
  };
}

async function commitReplacement(
  selected: Selected,
  authority: Authority,
  pin: Uint8Array,
  staged?: StagedPin,
): Promise<Completed | Blocked | CurrentPin> {
  const { vault, previous, origin, ownerId, signal } = selected;
  const unlock = new PinUnlock(async () => Uint8Array.from(pin));
  const clearPin = () => {
    pin.fill(0);
    unlock.cancel();
  };

  signal.addEventListener('abort', clearPin, { once: true });

  try {
    if (!isVaultPin(pin)) {
      throw new VaultError('pin-invalid');
    }

    const active = await vault.getLatestKey(ownerId, previous.context.key);

    if (active?.salt !== previous.salt || wrappingAad(active.context) !== wrappingAad(previous.context)) {
      throw new VaultError('revision-conflict');
    }

    const currentPin = await isCurrentPin(vault, previous, pin, signal);

    if (currentPin) {
      return { status: 'current-pin' };
    }

    const check = await inspectRecovery(selected, authority, staged?.recipient);

    if (check.blocked) {
      return check.blocked;
    }

    if (staged && (check.enrolled || !check.verified.head.previouslyEnrolled.has(staged.recipient.deviceId))) {
      const resumed = await approveAndInstall(selected, authority, staged, check, unlock);

      if (resumed) {
        return resumed;
      }
    }

    if (check.verified.head.members.size >= 64) {
      throw new VaultPinRecoveryLimit('devices');
    }

    const recipient: WrappingContext = {
      ownerId,
      origin,
      key: check.verified.head.key,
      deviceId: crypto.randomUUID(),
      method: 'pin-argon2id',
      methodId: createPinMethodId(crypto),
    };

    signal.throwIfAborted();

    const custody = await DeviceCustody.prepare(recipient, unlock, crypto, signal);
    const replacement = await vault.stagePinReplacement({
      previous,
      recipient,
      recoveryDeviceId: authority.recipient.deviceId,
      expected: selected.expected,
      custody,
      roster: check.roster,
      signal,
    });
    const result = await approveAndInstall(selected, authority, replacement, { ...check, enrolled: false }, unlock);

    if (!result) {
      throw new VaultError('pin-retry');
    }

    return result;
  } finally {
    signal.removeEventListener('abort', clearPin);
    clearPin();
  }
}

async function isCurrentPin(vault: IndexedDbVaultStorage, previous: WrappedKey, pin: Uint8Array, signal: AbortSignal) {
  const pair = await vault.localPasskeys?.getPair(previous.context);
  const wrapper = previous.context.method === 'pin-argon2id' ? previous : pair?.resource.alternate;

  if (wrapper?.context.method !== 'pin-argon2id') {
    return false;
  }

  const unlock = new PinUnlock(async () => Uint8Array.from(pin));
  let secret: Uint8Array | undefined;
  const cancel = () => {
    secret?.fill(0);
    unlock.cancel();
  };

  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });

  try {
    const unlocked = await unlock.secret(wrapper.context);

    secret = unlocked;
    const cipher = new WebCryptoCipher(crypto);
    const raw = await cipher.unwrap(secret, wrapper.context, wrapper);

    raw.fill(0);
    signal.throwIfAborted();

    return true;
  } catch (error) {
    if (error instanceof CryptoContractError && error.code === 'integrity-failure') {
      signal.throwIfAborted();

      return false;
    }

    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

async function approveAndInstall(
  selected: Selected,
  authority: Authority,
  stage: StagedPin,
  check: Awaited<ReturnType<typeof inspectRecovery>>,
  unlock: PinUnlock,
): Promise<Completed | Blocked | undefined> {
  const { vault, previous, api, path, signal } = selected;
  const staged = stage.recipient;
  const custody = new DeviceCustody(vault, staged, unlock, crypto);
  // The caller owns the vault connection. Only release this operation's in-memory custody.
  const cancel = () => custody.lock();

  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });

  try {
    const opened = await openStagedCustody(custody, signal);

    if (!opened) {
      return;
    }

    const keys = await custody.publicKeys();

    if (!check.enrolled) {
      const proof = await requestPairingProof(api, path, custody, {
        ...staged,
        key: check.verified.head.key,
        keys,
        backed: true,
        abortSignal: signal,
      });

      await recoverCheckpointApproval(api, path, authority, proof, {
        membership: check.verified,
        enrolled: false,
        generations: check.history,
        signal,
        beforeSubmit: (approvalEpoch) => vault.markPinApproval({ stage, approvalEpoch, signal }),
      });
    }

    const current = await inspectRecovery(selected, authority, staged);

    if (current.blocked) {
      // A new draft needs its own consent. The approval stays resumable.
      return current.blocked;
    }

    const member = current.verified.head.members.get(staged.deviceId);

    if (
      member?.memberKind !== 'device' ||
      member.challenge.ownerId !== staged.ownerId ||
      member.challenge.keys.signing !== keys.signing ||
      member.challenge.keys.encryption !== keys.encryption ||
      current.verified.records.every(
        ({ payload: { signer, change } }) =>
          signer !== authority.recipient.deviceId ||
          change.kind !== 'approve' ||
          change.proof.deviceId !== staged.deviceId,
      )
    ) {
      throw new VaultError('recovery-required');
    }

    const recipient = { ...staged, key: current.verified.head.key };
    const grants = verifiedGrants(current.verified, staged.deviceId);
    const wrappers = await wrapGrants(recipient, grants, current.history, { unlock, custody, signal });

    const localPair = await vault.localPasskeys?.getPair(previous.context);
    const passkeyRemoved =
      previous.context.method === 'passkey-prf' || localPair?.resource.alternate.context.method === 'passkey-prf';
    const committed = await vault.commitPinReplacement({
      previous,
      recipient,
      wrappers,
      roster: current.roster,
      signal,
      draft: { deviceId: previous.context.deviceId, digest: current.draftDigest },
      validatePending: () => validateAtSwap(selected, current, recipient),
    });

    return { ...committed, passkeyRemoved };
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

async function validateAtSwap(
  { replica, previous }: Selected,
  { id, draftDigest, history }: Awaited<ReturnType<typeof inspectRecovery>>,
  recipient: WrappingContext,
) {
  const [pending, draft] = await Promise.all([
    replica.pending(id),
    replica.localDraft(personalVaultDraftKey(id, previous.context.deviceId)),
  ]);
  const retained = new Set([...history, recipient.key.generation]);
  const hasUnwrappedGeneration =
    pending && syncWriteMembers(pending).some(({ envelope: { context } }) => !retained.has(context.key.generation));
  const digest = await deviceDraftDigest(draft);

  if (hasUnwrappedGeneration || digest !== draftDigest) {
    throw new VaultError('revision-conflict');
  }
}

async function openStagedCustody(custody: DeviceCustody, signal: AbortSignal) {
  try {
    await custody.unlock();

    signal.throwIfAborted();

    return true;
  } catch (error) {
    signal.throwIfAborted();

    if (error instanceof VaultError && error.code === 'pin-retry') {
      return false;
    }

    throw error;
  }
}

async function wrapGrants(
  recipient: WrappingContext,
  grants: ReturnType<typeof verifiedGrants>,
  history: readonly number[],
  { unlock, custody, signal }: { unlock: PinUnlock; custody: DeviceCustody; signal: AbortSignal },
) {
  const cipher = new WebCryptoCipher(crypto);
  const secret = await unlock.secret(recipient);
  const wrappers = [];
  const clear = () => secret.fill(0);

  signal.addEventListener('abort', clear, { once: true });

  try {
    for (const generation of [...history, recipient.key.generation]) {
      signal.throwIfAborted();
      const grant = grants.get(generation);

      if (!grant) {
        throw new VaultError('recovery-required');
      }

      const raw = await custody.openMembership(grant.binding, grant);

      try {
        const wrapped = await cipher.wrap(secret, raw, { ...recipient, key: { ...recipient.key, generation } });

        wrappers.push(wrapped);
      } finally {
        raw.fill(0);
      }
    }

    return wrappers;
  } finally {
    signal.removeEventListener('abort', clear);
    clear();
  }
}
