import type { HttpHeaders } from '@angular/common/http';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, LOCALE_ID, Service, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NEVER, firstValueFrom, fromEvent, takeUntil, tap } from 'rxjs';

import { Session } from '../session/session';
import { isSession } from '../session/models';

@Service({ autoProvided: false })
export class AuthHttp {
  private readonly http = inject(HttpClient);
  private readonly session = inject(Session);
  private readonly destroyRef = inject(DestroyRef);
  private readonly locale = inject(LOCALE_ID).startsWith('es') ? 'es' : 'en';

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    additionalHeaders?: Record<string, string>,
  ): Promise<T> {
    const version = this.session.operationVersion();
    const cancellation = this.session.cancellation();

    try {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        await this.session.token();
      }

      if (version !== this.session.operationVersion()) {
        throw new DOMException('Cancelled', 'AbortError');
      }

      if (cancellation.aborted || signal?.aborted) {
        throw new DOMException('Cancelled', 'AbortError');
      }

      const headers = { ...additionalHeaders, 'x-auth-locale': this.locale };
      const result = await firstValueFrom(
        this.http.request<T>(method, `/api/auth${path}`, { body, headers, transferCache: false }).pipe(
          takeUntilDestroyed(this.destroyRef),
          takeUntil(fromEvent(cancellation, 'abort')),
          takeUntil(signal ? fromEvent(signal, 'abort') : NEVER),
          tap((session) => {
            if (!isSession(session)) {
              return;
            }

            if (version !== this.session.operationVersion()) {
              throw new DOMException('Cancelled', 'AbortError');
            }

            this.session.accept(session);
          }),
        ),
      );

      return result;
    } catch (error) {
      if (cancellation.aborted || signal?.aborted || version !== this.session.operationVersion()) {
        throw new DOMException('Cancelled', 'AbortError');
      }

      await this.refreshAfterFailure(error, method);

      throw error;
    }
  }

  private async refreshAfterFailure(error: unknown, method: string): Promise<void> {
    if (!(error instanceof HttpErrorResponse)) {
      return;
    }

    const invalidSession = ['session_expired', 'authentication_required'].includes(error.error?.error);
    const uncertainWrite =
      !invalidSession && !['GET', 'HEAD', 'OPTIONS'].includes(method) && (error.status === 0 || error.status >= 500);

    if (invalidSession || uncertainWrite) {
      await this.session.load(true);
    }
  }
}

export function retryDelay(headers: HttpHeaders): number | null {
  const value = headers.get('retry-after');

  if (!value) {
    return null;
  }

  const seconds = Number(value);

  return Number.isFinite(seconds) ? Math.max(0, seconds) : null;
}
