import { HttpErrorResponse } from '@angular/common/http';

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
