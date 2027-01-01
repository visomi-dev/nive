import { keyDomainId, vaultLocalKey, VaultError } from '@visomi-stack/shared-db';

import { newBinding, type RuntimeCustody } from './vault-custody';
import { vaultPath, type Target, type VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import {
  awaitPairing,
  expiredUnapprovedPairing,
  initialKey,
  initialRoster,
  installGrants,
  requireRosterProduct,
  prepareInitialMembership,
  requireInitialRecoveryCopy,
  requestPairing,
  type PairingNotice,
} from './vault-membership';
import { localVaultLockState } from './vault-protocol';
import type { Enrollment, FileVaultStorage } from './vault-storage';

type VaultProvisioning = {
  api: VaultHttp;
  storage: FileVaultStorage;
  household: boolean;
  signal: AbortSignal;
  openCustody: (binding: Enrollment['binding']) => Promise<RuntimeCustody>;
  activate: (custody: RuntimeCustody, epoch: number) => void;
};

export async function initializeVault(
  provision: VaultProvisioning,
  confirm: (signal: AbortSignal, passphrase: string) => Promise<void>,
) {
  const { api, storage, signal, openCustody, activate } = provision;
  const key = await initialKey(api, storage, signal);
  const pending = storage.enrollment?.initializing;

  if (
    pending &&
    Date.parse(
      pending.primary.payload.change.kind === 'bootstrap' ? pending.primary.payload.change.proof.expiresAt : '',
    ) > Date.now()
  ) {
    throw new Error('init_resume');
  }

  await storage.reset();

  const binding = newBinding(api, key);
  const custody = await openCustody(binding);

  try {
    await custody.vault.initialize(binding);

    const staged = await prepareInitialMembership(api, custody, confirm, signal);

    await storage.setEnrollment(staged);

    const { head, records, roster } = await finishVaultEnrollment(api, custody, staged, provision, signal);

    requireInitialRecoveryCopy(roster, staged.initializing.recoveryCopy.recipient.deviceId);

    await new VaultLedger(storage, custody, { head, records, roster }, api, signal).initialize(head);

    activate(custody, head.pin.epoch);
  } catch (error) {
    custody.close();

    if (!storage.enrollment) {
      await storage.reset();
    }

    throw error;
  }
}

export async function joinVault(
  provision: VaultProvisioning,
  notify: (value: PairingNotice) => void,
  householdTarget?: Target,
) {
  const { api, storage, household, signal, openCustody, activate } = provision;
  const roster = await pairingRoster(provision, householdTarget);

  await storage.reset();

  const binding = newBinding(api, roster.key);
  const custody = await openCustody(binding);

  try {
    const staged = await requestPairing(api, custody, storage, { household, notify }, signal);
    const { head, records, roster: installed } = await finishVaultEnrollment(api, custody, staged, provision, signal);

    const ledger = new VaultLedger(storage, custody, { head, records, roster: installed }, api, signal);

    await (household ? ledger.readHousehold() : ledger.read());

    activate(custody, head.pin.epoch);
  } catch (error) {
    custody.close();

    if (!storage.enrollment) {
      await storage.reset();
    }

    throw error;
  }
}

async function pairingRoster({ api, storage, household, signal }: VaultProvisioning, householdTarget?: Target) {
  const stored = storage.enrollment;

  const target = await (householdTarget ?? api.workspace(signal, { stored: stored?.binding.key }));
  const key = { ...vaultLocalKey(target), generation: 1 };
  const roster = await api.roster(vaultPath(key), signal, key.product);

  requireRosterProduct(roster, stored?.binding.key ?? key);

  if (!roster?.objectBackup || Boolean(roster.household) !== household) {
    throw new Error(household ? 'household_missing' : 'vault_missing');
  }

  if (roster.phase !== 'ready') {
    throw new Error('rotation_pending');
  }

  const expected = { ...key, generation: roster.key.generation };

  if (keyDomainId(api.ownerId, roster.key) !== keyDomainId(api.ownerId, expected)) {
    throw new VaultError('corrupt');
  }

  if (stored && (vaultPath(stored.binding.key) !== vaultPath(key) || !expiredUnapprovedPairing(stored, roster))) {
    throw new Error('unlock_existing');
  }

  return roster;
}

export async function finishVaultEnrollment(
  api: VaultHttp,
  custody: RuntimeCustody,
  enrollment: Enrollment,
  { storage, household }: { storage: FileVaultStorage; household: boolean },
  signal: AbortSignal,
) {
  const roster = await (enrollment.joining
    ? awaitPairing(api, enrollment, signal)
    : initialRoster(api, vaultPath(enrollment.binding.key), enrollment, signal));

  if (Boolean(roster.household) !== household) {
    throw new VaultError('corrupt');
  }

  const verified = await installGrants(api, custody, { enrollment, storage, roster }, signal);

  return { roster, ...verified };
}

export async function refreshVaultMembership(
  api: VaultHttp,
  custody: RuntimeCustody,
  storage: FileVaultStorage,
  household: boolean,
  signal: AbortSignal,
) {
  const enrollment = requireVaultEnrollment(api, storage);
  const { key } = enrollment.binding;
  const roster = await api.roster(vaultPath(key), signal, key.product);

  if (!roster) {
    throw new Error('vault_missing');
  }

  if (Boolean(roster.household) !== household) {
    throw new VaultError('corrupt');
  }

  const verified = await installGrants(api, custody, { enrollment, storage, roster }, signal);

  return { roster, ...verified };
}

export function requireVaultEnrollment(api: VaultHttp, storage: FileVaultStorage) {
  const saved = storage.enrollment;

  if (!saved) {
    throw new Error(localVaultLockState(storage));
  }

  if (saved.binding.ownerId !== api.ownerId || saved.binding.origin !== api.origin) {
    throw new Error('account_mismatch');
  }

  return saved;
}
