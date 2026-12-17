import { HttpErrorResponse } from '@angular/common/http';
import { CryptoContractError } from '@visomi-stack/shared-db';
import { vaultFailureState } from '@visomi-stack/web-frontend-db';

const vaultRecoveryExpired = () =>
  $localize`:@@vaultRecoveryExpired:Recovery setup expired. Start again and save the new file.`;
const vaultDeletionPending = () =>
  $localize`:@@vaultDeletionPending:Deletion is in progress. Return to Your vaults and retry deleting this vault in a minute.`;
const vaultPinInvalid = () =>
  $localize`:@@vaultPinInvalid:Enter a 6-digit PIN. When setting it up, enter the same PIN twice.`;
const vaultHistoryExpired = () =>
  $localize`:@@vaultHistoryExpired:This device is older than the retained synchronization history. Keep its encrypted copy and pending changes. Recovery requires trusted client state; synchronization will not reset its checkpoint.`;
const vaultBackupStorageRetry = () =>
  $localize`:@@vaultBackupStorageRetry:We couldn’t verify the encrypted backup. Your local data is unchanged. Try again later.`;
const vaultOperationExpired = () =>
  $localize`:@@vaultOperationExpired:The retry window for this pending change expired. Keep the encrypted copy, synchronize, and explicitly resolve it before creating a new operation.`;
const vaultUnavailable = () =>
  $localize`:@@vaultUnavailable:Private storage is unavailable on this device. The server can’t read your private data.`;

const vaultPinRetry = () => $localize`:@@vaultPinRetry:This PIN didn't unlock the vault. Check it and try again.`;

const vaultAlternatePinRetry = () =>
  $localize`:@@vaultAlternatePinRetry:That PIN didn’t unlock the vault. Try again or use your passkey.`;

export const vaultOpenFailed = () => $localize`:@@vaultOpenFailed:Couldn’t open the vault. Try again.`;

const vaultLocked = () => $localize`:@@vaultLocked:Private resources are locked.`;
const vaultReady = () => $localize`:@@vaultReady:Unlocked on this device.`;
const vaultCorrupt = () =>
  $localize`:@@vaultCorrupt:We couldn’t verify the encrypted data. Keep the encrypted copy and restore from a trusted backup.`;
const vaultQuota = () => $localize`:@@vaultQuota:You’ve reached a storage or encryption limit.`;
const vaultRecovery = () =>
  $localize`:@@vaultRecovery:This device doesn’t have a usable key. Use the product’s recovery or device approval process. Resetting a password won’t recover private data.`;
const vaultUnlockToUpdate = () =>
  $localize`:@@vaultUnlockToUpdate:Open your vault with your passkey to update this device.`;
const vaultNoPrf = () =>
  $localize`:@@vaultNoPrf:This credential or browser can’t unlock private resources. Use a compatible device. The server can’t unlock this resource.`;
const vaultPasskeyNotRegistered = () =>
  $localize`:@@vaultPasskeyNotRegistered:Use a passkey registered to this account. You can manage your passkeys in Security.`;
const vaultCancelled = () => $localize`:@@vaultCancelled:Unlock canceled. Your private resources are still locked.`;
const vaultOrigin = () =>
  $localize`:@@vaultOrigin:This credential belongs to a different site. Go back to the site where you set it up.`;
const vaultConflict = () =>
  $localize`:@@vaultConflict:There’s a newer encrypted change. Sync and resolve the conflict before trying again.`;

export function vaultPrimaryMessage(method: string | undefined): string {
  return method === 'pin-argon2id'
    ? $localize`:@@vaultPrimaryPinRequired:Lock the vault and unlock with your primary PIN to continue.`
    : $localize`:@@vaultPrimaryPasskeyRequired:Lock the vault and unlock with your primary passkey to continue.`;
}

const messages = new Map<string, () => string>([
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
  ['recovery_setup_expired', vaultRecoveryExpired],
  ['vault_deletion_pending', vaultDeletionPending],
  ['vault_backup_busy', vaultDeletionPending],
  [
    'policy_migration_required',
    () =>
      $localize`:@@vaultPolicyMigrationRequired:This vault uses an older policy. Return to Your vaults. Keep any encrypted copies and recovery files from this vault.`,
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
    () => $localize`:@@vaultWriterSyncRequired:Sync to make changes. You can still read the vault.`,
  ],
  ['nonce-budget-exhausted', vaultQuota],
  ['device_approval_required', vaultRecovery],
  ['unlock-to-update', vaultUnlockToUpdate],
  ['unsupported-prf', vaultNoPrf],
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
  return (messages.get(state) ?? fallback)();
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
