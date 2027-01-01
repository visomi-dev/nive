import { ApproverPairingCode, RecipientPairingCode } from '@visomi-stack/web-frontend-db/pairing';
import {
  deviceProofMessage,
  deviceProofSchema,
  keyDomainId,
  vaultLocalKey,
  membershipChange,
  membershipRecipient,
  pairingCodeExchangeSchema,
  requireMembershipRoster,
  verifiedGrants,
  verifiedSigningKey,
  verifyMembershipLog,
  verifyMembershipRecord,
  VaultError,
  type DeviceProof,
  type DeviceDelivery,
  type WrappingContext,
  type MembershipHead,
  type MembershipPin,
  type SigningPin,
  type VaultProduct,
  type rosterSchema,
} from '@visomi-stack/shared-db';
import { membershipCrypto, provisionDeviceIdentity, writeRecoveryCopy } from '@visomi-stack/web-frontend-db';

import { requestProof, type RuntimeCustody } from './vault-custody';
import { rollbackVaultDenial, vaultPath, workspaceTarget, VaultHttpError, type VaultHttp } from './vault-http';
import { type Enrollment, type FileVaultStorage } from './vault-storage';

export type Roster = ReturnType<typeof rosterSchema.parse>;
export type PairingNotice = { pairingCode: string; reviewUrl: string };

export async function initialKey(api: VaultHttp, storage: FileVaultStorage, signal: AbortSignal) {
  const enrollment = storage.enrollment;

  if (enrollment && !enrollment.initializing) {
    throw new Error('vault_exists');
  }

  let key = enrollment?.binding.key;

  if (!key) {
    const target = await api.workspace(signal, { create: true });

    key = { ...vaultLocalKey(target), generation: 1 };
  }

  const roster = await api.roster(vaultPath(key), signal, key.product);

  if (roster) {
    requireRosterProduct(roster, key);

    throw new Error(enrollment?.initializing ? 'init_resume' : 'vault_exists');
  }

  return key;
}

export function requireRosterProduct(roster: Roster | undefined, key: Roster['key']): void {
  if (roster && roster.key.product !== key.product) {
    throw new VaultError('unsupported-version');
  }
}

export async function verifiedRoster(api: VaultHttp, roster: Roster, key: Roster['key'], pin: MembershipPin) {
  requireRosterProduct(roster, key);
  const { ownerId } = api;

  if (
    !roster.objectBackup ||
    keyDomainId(ownerId, roster.key) !== keyDomainId(ownerId, { ...key, generation: roster.key.generation })
  ) {
    throw new VaultError('corrupt');
  }

  const { records } = roster.membership;
  const genesisOwner = roster.household ? roster.membership.ownerId : ownerId;
  const head = await verifyMembershipLog(membershipCrypto(crypto), roster.membership, pin, genesisOwner, roster.key);

  if (head.pin.epoch !== roster.epoch || (head.rotating && roster.phase !== 'rotating')) {
    throw new VaultError('corrupt');
  }

  const devices = roster.devices
    .filter(({ revokedAt }) => !revokedAt)
    .map(({ id, ownerId: memberOwnerId, signing, encryption }) => ({
      id,
      ownerId: memberOwnerId,
      signing,
      encryption,
    }));

  requireMembershipRoster(head, devices);

  return { head, records };
}

export async function prepareInitialMembership(
  api: VaultHttp,
  custody: RuntimeCustody,
  confirmSaved: (signal: AbortSignal, passphrase: string) => Promise<void>,
  signal: AbortSignal,
) {
  const { binding, device, vault, devices } = custody;
  const { ownerId, key, deviceId } = binding;
  const keys = await device.publicKeys();
  const proof = await requestProof(api, key, { deviceId, keys }, (value) => device.prove(value), signal);
  const primary = await device.signMembership({
    ownerId,
    signer: deviceId,
    key,
    epoch: 1,
    previous: null,
    change: { kind: 'bootstrap', proof, memberKind: 'device' },
  });
  const head = await verifyMembershipRecord(membershipCrypto(crypto), primary);
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  const origin = await api.recoveryOrigin(signal);

  try {
    const identity = await provisionDeviceIdentity(crypto, async (material) => {
      bytes = Uint8Array.from(material);
    });
    const recoveryKeys = await devices.publicKeys(identity);
    const recoveryDevice = { deviceId: crypto.randomUUID(), keys: recoveryKeys };
    const recoveryProof = await requestProof(
      api,
      key,
      recoveryDevice,
      (value) => devices.prove(identity, value),
      signal,
    );
    const recipient = await membershipRecipient(membershipCrypto(crypto), recoveryProof, key);
    const delivery = await vault.deliver(recipient, devices);
    const recovery = await device.signMembership(
      membershipChange(binding, head, {
        kind: 'approve',
        memberKind: 'recovery',
        delivery,
        proof: recoveryProof,
      }),
      head,
    );
    const recovered = await verifyMembershipRecord(membershipCrypto(crypto), recovery, head);
    const signer = { deviceId, signing: proof.keys.signing };

    if (!bytes) {
      throw new VaultError('corrupt');
    }

    const { copy, passphrase } = await writeRecoveryCopy(
      { origin, recipient, signer, membership: recovered.pin },
      bytes,
    );

    bytes.fill(0);

    await confirmInitialRecovery(proof, recoveryProof, confirmSaved, signal, passphrase);

    return { binding, anchor: recovered.pin, initializing: { primary, recovery, recoveryCopy: copy } };
  } finally {
    bytes?.fill(0);
  }
}

async function confirmInitialRecovery(
  proof: DeviceProof,
  recoveryProof: DeviceProof,
  confirmSaved: (signal: AbortSignal, passphrase: string) => Promise<void>,
  signal: AbortSignal,
  passphrase: string,
) {
  const deadline = Math.min(Date.parse(proof.expiresAt), Date.parse(recoveryProof.expiresAt));
  const wait = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, deadline - Date.now()))]);

  await confirmSaved(wait, passphrase);

  wait.throwIfAborted();
}

export async function requestPairing(
  api: VaultHttp,
  custody: RuntimeCustody,
  storage: FileVaultStorage,
  { household, notify }: { household: boolean; notify: (value: PairingNotice) => void },
  signal: AbortSignal,
): Promise<Enrollment> {
  const { binding, device } = custody;
  const base = `${vaultPath(binding.key)}/devices/pairing`;
  const keys = await device.publicKeys();
  const recipient = { deviceId: binding.deviceId, keys };
  const proof = await requestProof(api, binding.key, recipient, (value) => device.prove(value), signal);
  const path = `${base}/${proof.requestId}`;
  const wait = pairingLifetime(proof, signal);
  const attempt = await RecipientPairingCode.start(crypto, wait);
  let staged = false;

  try {
    const response = await api.request(base, wait, proof);
    const published = deviceProofSchema.parse(response);

    requireSameProof(proof, published);

    await api.request(`${path}/code`, wait, { step: 'r1', r1: attempt.r1 });

    const review = new URL('/en/vault/pairing', api.origin);
    const { tenantId, scopeId } = workspaceTarget(binding.key);

    review.search = new URLSearchParams({
      sample: 'vault-backup',
      tenantId,
      scopeId,
      objectId: scopeId,
      requestId: proof.requestId,
      ...(household ? { kind: 'family' } : {}),
    }).toString();
    notify({ pairingCode: attempt.code, reviewUrl: review.href });
    const answer = await api.waitForPairing(async () => {
      const state = await exchange(api, path, wait);

      return state.a1 ?? undefined;
    }, wait);
    const r2 = await attempt.finish(proof, answer);
    const value = { binding, anchor: answer.signer.membership, joining: { proof, signer: answer.signer, r2 } };

    wait.throwIfAborted();

    await storage.setEnrollment(value);

    staged = true;

    return value;
  } finally {
    attempt.clear();

    if (!staged) {
      await api.request(path, AbortSignal.timeout(2000), undefined, 'DELETE').catch(() => undefined);
    }
  }
}

export async function awaitPairing(api: VaultHttp, enrollment: Enrollment, signal: AbortSignal) {
  const { binding, joining } = enrollment;

  if (!joining) {
    throw new VaultError('corrupt');
  }

  const { proof, signer, r2 } = joining;
  const base = vaultPath(binding.key);
  const path = `${base}/devices/pairing/${proof.requestId}`;
  const read = async () => {
    const roster = await api.roster(base, signal, binding.key.product);

    requireRosterProduct(roster, binding.key);

    return roster?.membership.records.some(
      ({ payload }) => payload.change.kind === 'approve' && payload.change.proof.deviceId === binding.deviceId,
    )
      ? roster
      : undefined;
  };
  const existing = await read();
  const wait = pairingLifetime(proof, signal);
  const roster = await (existing ??
    postPairingFinish(api, path, r2, wait, binding.key.product).then(() => api.waitForPairing(read, wait)));
  const verified = await verifiedRoster(api, roster, binding.key, signer.membership);
  const approval = verified.records.find(
    ({ payload: { change } }) => change.kind === 'approve' && change.proof.deviceId === binding.deviceId,
  )?.payload;

  const approver = verified.records.find(
    ({ payload: { change } }) =>
      (change.kind === 'approve' || change.kind === 'bootstrap') && change.proof.deviceId === signer.deviceId,
  )?.payload.change;

  if (
    verifiedSigningKey(verified, signer.deviceId) !== signer.signing ||
    !approver ||
    (approver.kind !== 'approve' && approver.kind !== 'bootstrap') ||
    approver.proof.ownerId !== binding.ownerId ||
    approval?.change.kind !== 'approve' ||
    approval.signer !== signer.deviceId ||
    approval.previous !== signer.membership.checkpoint ||
    approval.epoch !== signer.membership.epoch + 1
  ) {
    throw new VaultError('corrupt');
  }

  requireSameProof(proof, approval.change.proof);

  return roster;
}

async function postPairingFinish(api: VaultHttp, path: string, r2: string, signal: AbortSignal, product: VaultProduct) {
  try {
    await api.request(`${path}/code`, signal, { step: 'r2', r2 });
  } catch (error) {
    if (rollbackVaultDenial(error, product)) {
      throw error;
    }

    const state = await exchange(api, path, signal).catch(() => undefined);

    if (state?.r2 !== r2) {
      // Approval can consume the request before the read. Reconcile membership independently.
      if (error instanceof VaultHttpError && error.status === 404) {
        return;
      }

      throw error;
    }
  }
}

export async function approvePairing(
  api: VaultHttp,
  custody: RuntimeCustody,
  { roster, head, id, code }: { roster: Roster; head: MembershipHead; id: string; code: string },
  signal: AbortSignal,
) {
  const base = vaultPath(head.key);
  const path = `${base}/devices/pairing/${id}`;
  const response = await api.request(path, signal);
  const proof = deviceProofSchema.parse(response);
  const { binding, device, devices, vault } = custody;
  const valid = await devices.verify(proof);

  if (
    proof.requestId !== id ||
    proof.ownerId !== binding.ownerId ||
    keyDomainId(proof.ownerId, proof.key) !== keyDomainId(binding.ownerId, head.key) ||
    !valid
  ) {
    throw new VaultError('corrupt');
  }

  const wait = pairingLifetime(proof, signal);
  const attempt = new ApproverPairingCode(code);

  try {
    const keys = await device.publicKeys();
    const pin: SigningPin = {
      deviceId: binding.deviceId,
      signing: keys.signing,
      membership: head.pin,
    };
    const r1 = await api.waitForPairing(async () => {
      const state = await exchange(api, path, wait);

      return state.r1 ?? undefined;
    }, wait);
    const a1 = await attempt.start(crypto, proof, r1, pin);

    await api.request(`${path}/code`, wait, { step: 'a1', a1 });

    const r2 = await api.waitForPairing(async () => {
      const state = await exchange(api, path, wait);

      return state.r2 ?? undefined;
    }, wait);

    attempt.finish(r2);
    const recipient = await membershipRecipient(membershipCrypto(crypto), proof, head.key);
    const delivery = await vault.deliver(recipient, devices);
    const history = [];

    for (const generation of roster.history ?? []) {
      const previous = await vault.deliverHistory({ ...recipient, key: { ...head.key, generation } }, devices);

      history.push(previous);
    }
    const record = await device.signMembership(
      membershipChange(binding, head, {
        kind: 'approve',
        memberKind: 'device',
        proof,
        delivery,
        ...(history.length ? { history } : {}),
      }),
      head,
    );

    await verifyMembershipRecord(membershipCrypto(crypto), record, head);

    await api.request(`${base}/devices/approve`, wait, record);
  } finally {
    attempt.clear();
  }
}

export async function installGrants(
  api: VaultHttp,
  custody: RuntimeCustody,
  { enrollment, storage, roster }: { enrollment: Enrollment; storage: FileVaultStorage; roster: Roster },
  signal: AbortSignal,
) {
  const { binding, anchor } = enrollment;
  const verified = await verifiedRoster(api, roster, binding.key, anchor);
  const { head } = verified;
  const member = head.members.get(binding.deviceId);

  if (!member) {
    await storage.reset(true);

    throw new Error('revoked');
  }

  const keys = await custody.device.publicKeys();

  if (
    member.memberKind !== 'device' ||
    member.challenge.ownerId !== binding.ownerId ||
    keys.signing !== member.challenge.keys.signing ||
    keys.encryption !== member.challenge.keys.encryption
  ) {
    throw new VaultError('corrupt');
  }

  const blocked = roster.devices.find(({ id }) => id === binding.deviceId)?.removalRequested;

  if (blocked || roster.phase !== 'ready') {
    throw new Error('rotation_pending');
  }

  const next = { ...binding, key: head.key };
  const grants = verifiedGrants(verified, binding.deviceId);

  if (custody.vault.state !== 'ready' || binding.key.generation !== head.key.generation) {
    await installCurrentKey(custody, storage, next, grants.get(head.key.generation), signal);
  }

  await retainHistory(custody, next.key.generation, grants, signal);

  signal.throwIfAborted();

  if (anchor.checkpoint !== head.pin.checkpoint || enrollment.initializing || enrollment.joining) {
    await storage.setEnrollment({ binding: next, anchor: head.pin });
  }

  return verified;
}

async function retainHistory(
  custody: RuntimeCustody,
  currentGeneration: number,
  grants: ReadonlyMap<number, DeviceDelivery>,
  signal: AbortSignal,
) {
  for (const [generation, grant] of grants) {
    if (generation >= currentGeneration) {
      continue;
    }

    const retained = await custody.vault.hasHistory(grant.binding.key);

    if (retained) {
      continue;
    }

    const raw = await custody.device.openMembership(grant.binding, grant);

    try {
      signal.throwIfAborted();

      await custody.vault.installHistory(grant.binding.key, raw);
    } finally {
      raw.fill(0);
    }
  }
}

async function installCurrentKey(
  custody: RuntimeCustody,
  storage: FileVaultStorage,
  binding: WrappingContext,
  grant: DeviceDelivery | undefined,
  signal: AbortSignal,
) {
  const existing = await storage.getKey(keyDomainId(binding.ownerId, binding.key));

  if (existing) {
    await custody.vault.unlock(binding);

    return;
  }

  if (!grant) {
    throw new VaultError('recovery-required');
  }

  const raw = await custody.device.openMembership(grant.binding, grant);

  try {
    signal.throwIfAborted();

    if (custody.vault.state === 'ready') {
      await custody.vault.advanceGeneration(binding, raw);
    } else {
      await custody.vault.install(binding, raw);
    }
  } finally {
    raw.fill(0);
  }
}

function exchange(api: VaultHttp, path: string, signal: AbortSignal) {
  return api.request(`${path}/code`, signal).then((value) => pairingCodeExchangeSchema.parse(value));
}

function pairingLifetime(proof: DeviceProof, signal: AbortSignal) {
  const timeout = AbortSignal.timeout(Math.max(0, Date.parse(proof.expiresAt) - Date.now()));

  return AbortSignal.any([signal, timeout]);
}

function requireSameProof(expected: DeviceProof, received: DeviceProof) {
  if (deviceProofMessage(expected) !== deviceProofMessage(received) || expected.proof !== received.proof) {
    throw new VaultError('corrupt');
  }
}

export function requireInitialRecoveryCopy(roster: Roster, deviceId: string): void {
  if (roster.devices.every(({ id, recoveryCopyAvailable }) => id !== deviceId || !recoveryCopyAvailable)) {
    throw new Error('unavailable');
  }
}

export async function initialRoster(api: VaultHttp, path: string, enrollment: Enrollment, signal: AbortSignal) {
  const { key } = enrollment.binding;
  const read = async () => {
    const roster = await api.roster(path, signal, key.product);

    requireRosterProduct(roster, key);

    return roster;
  };
  const roster = await read();

  if (roster) {
    return roster;
  }

  const records = enrollment.initializing;

  if (!records) {
    throw new Error('vault_missing');
  }

  try {
    await api.request(`${path}/devices/bootstrap`, signal, records);
  } catch (error) {
    const current = await read().catch(() => undefined);

    if (current) {
      return current;
    }

    throw error;
  }

  const current = await read();

  if (!current) {
    throw new Error('unavailable');
  }

  return current;
}

export function expiredUnapprovedPairing(enrollment: Enrollment, roster: Roster): boolean {
  const { joining, binding } = enrollment;

  return Boolean(
    joining &&
    Date.parse(joining.proof.expiresAt) <= Date.now() &&
    roster.membership.records.every(
      ({ payload: { change } }) => !(change.kind === 'approve' && change.proof.deviceId === binding.deviceId),
    ),
  );
}
