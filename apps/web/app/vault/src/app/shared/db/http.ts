import { DOCUMENT } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, Service, inject } from '@angular/core';
import { firstValueFrom, fromEvent, takeUntil, timeout, TimeoutError } from 'rxjs';
import { VaultError } from '@visomi-stack/shared-db';
import { Session } from '@nive/web-angular/auth/session/session';

import { retryAfter, waitForVaultRetry } from './vault-retry';

// Route providers are recreated during navigation. The server budget is shared across those routes.
const cooldown = new WeakMap<AbortSignal, number>();

/** Same-origin, non-transferable persistence calls; the existing interceptor supplies CSRF on mutations. */
@Service({ autoProvided: false })
export class DatabaseHttp {
  private readonly http = inject(HttpClient);
  private readonly session = inject(Session);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);

  async vault(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    method = body === undefined ? 'GET' : 'POST',
    timeoutMs?: number,
  ): Promise<unknown> {
    if (!this.document.defaultView || !this.session.full() || !validPath(path) || signal?.aborted) {
      throw new VaultError('unavailable');
    }

    const current = this.session.cancellation();
    const version = this.session.operationVersion();
    const controller = new AbortController();
    const cancel = () => controller.abort();

    if (current.aborted) {
      throw new VaultError('locked');
    }

    current.addEventListener('abort', cancel, { once: true });
    signal?.addEventListener('abort', cancel, { once: true });
    const removeDestroy = this.destroyRef.onDestroy(cancel);

    try {
      const result = await this.request(path, method, body, { session: current, signal: controller.signal, timeoutMs });

      if (
        controller.signal.aborted ||
        current.aborted ||
        version !== this.session.operationVersion() ||
        !this.session.full()
      ) {
        throw new VaultError('stale-operation');
      }

      return result;
    } finally {
      current.removeEventListener('abort', cancel);
      signal?.removeEventListener('abort', cancel);
      removeDestroy();
    }
  }

  private async request(
    path: string,
    method: string,
    body: unknown,
    { session, signal, timeoutMs = 15_000 }: { session: AbortSignal; signal: AbortSignal; timeoutMs?: number },
  ) {
    for (let delay = remainingCooldown(session); delay > 0; delay = remainingCooldown(session)) {
      await waitForVaultRetry(delay, signal);
    }

    signal.throwIfAborted();
    const request = this.http.request<unknown>(method, `/api/vault${path}`, { body, transferCache: false });

    try {
      const result = await firstValueFrom(
        request.pipe(timeout({ first: timeoutMs }), takeUntil(fromEvent(signal, 'abort'))),
      );

      return result;
    } catch (error) {
      if (error instanceof HttpErrorResponse && error.status === 429 && !session.aborted) {
        const until = Date.now() + retryAfter(error);

        cooldown.set(session, Math.max(cooldown.get(session) ?? 0, until));
      }

      if (error instanceof TimeoutError) {
        return Promise.reject(new HttpErrorResponse({ status: 0 }));
      }

      throw error;
    }
  }
}

function remainingCooldown(session: AbortSignal): number {
  return (cooldown.get(session) ?? 0) - Date.now();
}

function validPath(path: string): boolean {
  return path.startsWith('/') && !path.startsWith('//');
}
