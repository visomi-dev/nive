import { HttpErrorResponse } from '@angular/common/http';

import {
  RecoveryCopiesMissing,
  RecoveryCopiesRateLimited,
  RecoveryWordsRejected,
} from '../../db/example-vault-recovery';
import { VaultPinRecoveryLimit } from '../../db/vault-pin-recovery';
import { vaultErrorCode } from '../../shared/vault/vault-messages';

import { PinResetOffline } from './pin-reset-access';

export function pinResetFailure(error: unknown) {
  if (error instanceof RecoveryCopiesMissing) {
    return {
      kind: 'link' as const,
      message: $localize`:@@vaultPinResetNoCopy:There’s no backup for this vault. Link from a device that can open it.`,
    };
  }

  if (error instanceof RecoveryWordsRejected) {
    return {
      kind: 'words' as const,
      message: $localize`:@@vaultRecoveryWordsRetry:We couldn’t use those words. Check the order and spelling, then try again.`,
    };
  }

  if (error instanceof VaultPinRecoveryLimit) {
    return limitFailure(error.limit);
  }

  if (pinResetIsOffline(error)) {
    return {
      kind: 'words' as const,
      message: pinResetOffline(),
    };
  }

  if (pinResetNeedsVerification(error)) {
    return { kind: 'verify' as const, message: '' };
  }

  if (error instanceof RecoveryCopiesRateLimited || (error instanceof HttpErrorResponse && error.status === 429)) {
    return {
      kind: 'link' as const,
      message: $localize`:@@vaultRecoveryCopiesRateLimited:Wait ten minutes before trying again.`,
    };
  }

  return codedFailure(errorCode(error));
}

export function pinResetNeedsVerification(error: unknown): boolean {
  return errorCode(error) === 'reauthentication_required';
}

function errorCode(error: unknown): unknown {
  return error instanceof HttpErrorResponse ? error.error?.error : vaultErrorCode(error);
}

function pinResetIsOffline(error: unknown): boolean {
  return error instanceof PinResetOffline || (error instanceof HttpErrorResponse && error.status === 0);
}

const pinResetOffline = () => $localize`:@@vaultPinResetOffline:Check your internet connection and try again.`;

export function pinResetVerificationFailure(error: unknown): string {
  return pinResetIsOffline(error)
    ? pinResetOffline()
    : $localize`:@@vaultPinResetVerifyRetry:We couldn’t check your sign-in. Try again.`;
}

function codedFailure(code: unknown) {
  if (code === 'device_quota') {
    return limitFailure('devices');
  }

  if (['recovery-required', 'scope_access_denied', 'device_approval_required'].includes(String(code))) {
    return {
      kind: 'link' as const,
      message: $localize`:@@vaultPinResetLinkToOpen:We couldn’t use the backup for this vault. Link from a device that can open it.`,
    };
  }

  if (
    ['revision-conflict', 'membership_conflict', 'device_state_conflict', 'stale-operation', 'sync_conflict'].includes(
      String(code),
    )
  ) {
    return {
      kind: 'words' as const,
      message: $localize`:@@vaultPinResetConflict:This vault changed in another tab. Close it, then try again here.`,
    };
  }

  return {
    kind: 'words' as const,
    message: $localize`:@@vaultPinResetRetry:We couldn’t change your PIN. Enter your 12 words to try again.`,
  };
}

export const pinResetExpired = () =>
  $localize`:@@vaultPinResetExpired:Time ran out. Enter your 12 words to start again.`;

function limitFailure(limit: 'devices' | 'history') {
  const message =
    limit === 'history'
      ? $localize`:@@vaultPinResetHistoryLimit:This vault has reached its limit of 64 past keys. Open it on a linked device.`
      : $localize`:@@vaultPinResetDeviceLimit:This vault has 64 devices and backups. Remove one from a linked device, then try again.`;

  return { kind: limit === 'devices' ? ('device-limit' as const) : ('link' as const), message };
}
