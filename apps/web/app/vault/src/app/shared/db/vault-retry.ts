import { HttpErrorResponse } from '@angular/common/http';
import { VaultError } from '@visomi-stack/shared-db';
import { firstValueFrom, fromEvent, takeUntil, timer } from 'rxjs';

export function isTransientVaultFailure(error: unknown): error is HttpErrorResponse {
  if (!(error instanceof HttpErrorResponse)) {
    return false;
  }

  const serverError = error.status >= 500 && error.status < 600;

  return error.status === 0 || error.status === 429 || serverError;
}

export function rejectedByVaultLimiter(error: unknown): boolean {
  return (
    error instanceof HttpErrorResponse &&
    error.status === 429 &&
    error.error?.error === 'rate_limited' &&
    error.headers.has('Retry-After')
  );
}

export class VaultUnlockPaused extends VaultError {
  constructor(readonly retryAt: number) {
    super('unavailable');
    this.name = 'VaultUnlockPaused';
  }
}

/** Retry reads and idempotent sync requests while the owning operation is active. */
export async function retryVaultRequest<T>(
  request: () => Promise<T>,
  signal: AbortSignal,
  waitForLimit = waitForVaultRetry,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();

    try {
      const value = await request();

      return value;
    } catch (error) {
      signal.throwIfAborted();

      if (!isTransientVaultFailure(error) || attempt === 2) {
        throw error;
      }

      const delay = Math.max(1000 * 2 ** attempt, retryAfter(error));

      await (error.status === 429 ? waitForLimit(delay, signal) : waitForVaultRetry(delay, signal));
    }
  }
}

export async function waitForVaultRetry(delay: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();

  await firstValueFrom(timer(delay).pipe(takeUntil(fromEvent(signal, 'abort'))), { defaultValue: undefined });

  signal.throwIfAborted();
}

export function retryAfter(error: { status: number; headers: Pick<HttpErrorResponse['headers'], 'get'> }): number {
  const header = error.headers.get('Retry-After')?.trim() ?? '';

  const seconds = Number(header);

  if (/^\d+$/.test(header) && Number.isSafeInteger(seconds)) {
    return seconds * 1000;
  }

  const at = Date.parse(header);

  if (Number.isFinite(at)) {
    return Math.max(0, at - Date.now());
  }

  return error.status === 429 ? 60_000 : 0;
}
