import { HttpErrorResponse } from '@angular/common/http';
import {
  isTerminalSyncBatchRejection,
  SyncBatchRejected,
  syncNonceBudgetExhausted,
  VaultError,
  type VaultProduct,
} from '@visomi-stack/shared-db';

import { rollbackVaultDenial } from './vault-workspace-product';

export function vaultPushRejection(error: unknown, product: VaultProduct): unknown {
  if (!(error instanceof HttpErrorResponse) || rollbackVaultDenial(error, product)) {
    return error;
  }

  const code = error.error?.error;

  if (error.status === 409 && code === syncNonceBudgetExhausted) {
    return new SyncBatchRejected(new VaultError('nonce-budget-exhausted'));
  }

  if (error.status === 400 && ['request_invalid', 'sync_protocol_unsupported'].includes(code)) {
    return new SyncBatchRejected(new VaultError('unsupported-version'));
  }

  if (isTerminalSyncBatchRejection(error.status)) {
    return new SyncBatchRejected(error);
  }

  return error;
}

export function isSyncConflict(error: unknown): boolean {
  const code = error instanceof HttpErrorResponse ? error.error?.error : syncErrorCode(error);

  return [
    'sync_conflict',
    'revision_conflict',
    'idempotency_conflict',
    'device_state_conflict',
    'operation_expired',
    'revision-conflict',
  ].includes(String(code));
}

function syncErrorCode(error: unknown): unknown {
  if (error !== null && (typeof error === 'object' || typeof error === 'function') && 'code' in error) {
    return error.code;
  }

  return undefined;
}
