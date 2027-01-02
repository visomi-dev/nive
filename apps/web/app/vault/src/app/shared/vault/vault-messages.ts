import { HttpErrorResponse } from '@angular/common/http';
import { CryptoContractError } from '@visomi-stack/shared-db';
import { vaultFailureState } from '@visomi-stack/web-frontend-db';

const vaultRecoveryExpired = () =>
  $localize`:@@vaultRecoveryExpired:Your backup setup expired. Start backup setup again.`;
const vaultDeletionPending = () =>
  $localize`:@@vaultDeletionPending:Deletion is in progress. Return to Your vaults and retry deleting this vault in a minute.`;
const vaultPinInvalid = () =>
  $localize`:@@vaultPinInvalid:Enter a 6-digit PIN. When setting it up, enter the same PIN twice.`;
const vaultHistoryExpired = () =>
  $localize`:@@vaultHistoryExpired:This device has been out of sync for too long. Keep its encrypted copy and pending changes, and recover your data from a trusted device.`;
const vaultBackupStorageRetry = () =>
  $localize`:@@vaultBackupStorageRetry:We couldn’t verify your backup. Your data is still on this device, and you can try again later.`;
const vaultOperationExpired = () =>
  $localize`:@@vaultOperationExpired:The time to retry this change expired. Keep the encrypted copy, sync and resolve the pending change before saving another.`;
const vaultUnavailable = () => $localize`:@@vaultUnavailable:We couldn’t open your vault. Try again later.`;

const vaultPinRetry = () => $localize`:@@vaultPinRetry:This PIN didn’t unlock your vault. Check it and try again.`;

const vaultAlternatePinRetry = () =>
  $localize`:@@vaultAlternatePinRetry:That PIN didn’t unlock the vault. Try again or use your passkey.`;

export const vaultOpenFailed = () => $localize`:@@vaultOpenFailed:We couldn’t unlock your vault. Try again.`;

const vaultLocked = () => $localize`:@@vaultLocked:Your vault is locked.`;
const vaultReady = () => $localize`:@@vaultReady:Unlocked on this device.`;
const vaultCorrupt = () =>
  $localize`:@@vaultCorrupt:We couldn’t verify the encrypted data. Keep the encrypted copy and restore from a trusted backup.`;
const vaultQuota = () => $localize`:@@vaultQuota:You’ve reached a storage or encryption limit.`;

export const storageFullSave = () =>
  $localize`:@@storageFullSave:Your browser ran out of space before saving the change. Keep this form open and try saving again when there’s room.`;
export const storageFullUnlock = () =>
  $localize`:@@storageFullUnlock:Your browser ran out of space before saving the change. Free up space, unlock your vault, and make the change again.`;

export function isBrowserStorageQuota(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'QuotaExceededError';
}
const vaultRecovery = () => $localize`:@@vaultRecovery:Recover your vault with your words or link this device.`;
const vaultUnlockToUpdate = () =>
  $localize`:@@vaultUnlockToUpdate:Open your vault with your passkey to update this device.`;
const vaultNoPrf = () => $localize`:@@vaultNoPrf:This passkey can’t unlock your vault here. Use a PIN if you have one.`;
const vaultPasskeyNotRegistered = () =>
  $localize`:@@vaultPasskeyNotRegistered:Use your Nive passkey. You can check it in Passkey settings.`;
const vaultCancelled = () => $localize`:@@vaultCancelled:You canceled the request. Your vault is still locked.`;
const vaultOrigin = () => $localize`:@@vaultOrigin:Use the passkey on the site where you set it up.`;
const vaultConflict = () =>
  $localize`:@@vaultConflict:There’s a newer encrypted change. Sync and resolve the conflict before trying again.`;

export function vaultPrimaryMessage(method: string | undefined): string {
  return method === 'pin-argon2id'
    ? $localize`:@@vaultPrimaryPinRequired:Lock the vault and unlock with your primary PIN to continue.`
    : $localize`:@@vaultPrimaryPasskeyRequired:Lock the vault and unlock with your primary passkey to continue.`;
}

export const vaultReload = () => $localize`:@@vaultReloadTryAgain:Reload the page and try again.`;

const messages = new Map<string, () => string>([
  ['vault_reload', vaultReload],
  ['household_recovery_limit', () => $localize`:@@householdRecoveryLimit:You already have two Household backups.`],
  ['device_quota', () => $localize`:@@vaultDeviceQuota:This vault has reached its limit of 64 devices and backups.`],
  [
    'household_retirement_unavailable',
    () => $localize`:@@householdRetirementUnavailable:Ask the member to set up a new backup first.`,
  ],
  [
    'household_history_limit',
    () =>
      $localize`:@@householdHistoryLimit:This household has rotated its keys too many times to add members or devices for now.`,
  ],
  [
    'household_history_unshareable',
    () =>
      $localize`:@@householdHistoryUnshareable:This household’s encrypted history contains other data. Invitations are unavailable.`,
  ],
  [
    'household_invite_unavailable',
    () =>
      $localize`:@@householdInviteUnavailable:This invitation is unavailable. Check that you’re signed in with the invited email address, or ask for a new link.`,
  ],
  [
    'household_co_admin_exists',
    () => $localize`:@@householdCoAdminExists:Remove the current co-admin role before appointing someone else.`,
  ],
  [
    'recovery_replace_interrupted',
    () => $localize`:@@vaultRecoveryReplaceInterrupted:Keep both backups until you check Vault access.`,
  ],
  ['recovery_setup_expired', vaultRecoveryExpired],
  ['vault_deletion_pending', vaultDeletionPending],
  ['vault_backup_busy', vaultDeletionPending],
  [
    'policy_migration_required',
    () =>
      $localize`:@@vaultPolicyMigrationRequired:This vault needs an update. Go back to “Your vaults” and keep your existing recovery backups.`,
  ],
  ['pin-invalid', vaultPinInvalid],
  ['pin-retry', vaultPinRetry],
  ['sync_history_expired', vaultHistoryExpired],
  ['vault_backup_unavailable', vaultBackupStorageRetry],
  ['operation_expired', vaultOperationExpired],
  ['locked', vaultLocked],
  ['stale-operation', vaultLocked],
  ['ready', vaultReady],
  ['corrupt', vaultCorrupt],
  ['integrity-failure', vaultCorrupt],
  ['context-mismatch', vaultCorrupt],
  ['quota', vaultQuota],
  ['recovery-required', vaultRecovery],
  ['device-approval-required', vaultRecovery],
  [
    'draft-authorization-lost',
    () =>
      $localize`:@@vaultDraftAuthorizationLost:This device can no longer sync this vault. Your draft is still stored here and locked.`,
  ],
  [
    'writer-sync-required',
    () => $localize`:@@vaultWriterSyncRequired:Sync your data to edit it. You can still view it.`,
  ],
  ['nonce-budget-exhausted', vaultQuota],
  ['device_approval_required', vaultRecovery],
  ['unlock-to-update', vaultUnlockToUpdate],
  ['unsupported-prf', vaultNoPrf],
  [
    'unsupported-version',
    () => $localize`:@@vaultSyncUnsupportedVersion:This version can’t sync your changes. Try again after an update.`,
  ],
  ['passkey-required', () => $localize`:@@vaultPasskeyRequired:Create a passkey or use a PIN.`],
  ['passkey-not-registered', vaultPasskeyNotRegistered],
  ['cancelled', vaultCancelled],
  ['origin-mismatch', vaultOrigin],
  ['revision-conflict', vaultConflict],
  ['sync_conflict', vaultConflict],
  ['revision_conflict', vaultConflict],
  ['idempotency_conflict', vaultConflict],
  ['device_state_conflict', vaultConflict],
]);

export function vaultMessage(state: string, fallback = vaultUnavailable): string {
  const code = state === 'vault_migration_retained' ? 'policy_migration_required' : state;

  return (messages.get(code) ?? fallback)();
}

export function vaultErrorCode(error: unknown): string {
  if (error instanceof CryptoContractError) {
    return vaultFailureState(error.code);
  }

  const code = (error as { code?: unknown } | null)?.code;

  return typeof code === 'string' ? code : 'unavailable';
}

export function vaultWorkspaceNotice(
  error: unknown,
  backedSample: boolean,
  pending: boolean,
  primary?: string,
): string {
  if (backedSample && error instanceof HttpErrorResponse && error.status === 0 && pending) {
    return '';
  }

  const code = error instanceof HttpErrorResponse ? error.error?.error : vaultErrorCode(error);

  if (code === 'primary-required') {
    return vaultPrimaryMessage(primary);
  }

  if (code === 'pin-retry' && primary === 'passkey-prf') {
    return vaultAlternatePinRetry();
  }

  if (backedSample && code === 'scope_access_denied') {
    return $localize`:@@vaultBackedSampleDenied:This account doesn’t have access to the backup workspace.`;
  }

  return vaultMessage(typeof code === 'string' ? code : 'unavailable');
}
