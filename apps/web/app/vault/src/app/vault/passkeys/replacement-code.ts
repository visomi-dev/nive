import { HttpErrorResponse } from '@angular/common/http';
import { VaultError } from '@visomi-stack/shared-db';

export function replacementErrorCode(error: unknown): unknown {
  if (error instanceof HttpErrorResponse) {
    return error.error?.error;
  }

  return error instanceof VaultError ? error.code : undefined;
}

export function retryReplacementCode(error: unknown, attempts: number): boolean {
  if (attempts === 0) {
    return false;
  }

  if (error instanceof HttpErrorResponse) {
    const code = replacementErrorCode(error);

    if (error.status === 0 || error.status === 200 || (error.status >= 500 && code !== 'totp_unavailable')) {
      return true;
    }

    // The server uses this error for a wrong code and for an unusable flow, including its five-attempt limit.
    return error.status === 400 && code === 'verification_failed' && attempts < 5;
  }

  return error instanceof Error && error.message === 'authentication_unavailable';
}

export const restartReplacementCode = $localize`:@@replaceRestartCode:Start the passkey replacement again.`;
