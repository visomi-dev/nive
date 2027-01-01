import { DOCUMENT } from '@angular/common';
import {
  HttpClient,
  HttpContext,
  HttpContextToken,
  HttpErrorResponse,
  type HttpInterceptorFn,
  type HttpResponse,
} from '@angular/common/http';
import { DestroyRef, Service, inject } from '@angular/core';
import { firstValueFrom, fromEvent, Observable, takeUntil, timeout, TimeoutError } from 'rxjs';
import {
  hasVaultProductProtocol,
  isSyncActivityRequest,
  VaultError,
  vaultProductHeader,
  vaultProductProtocol,
  type MembershipRecord,
  type RecoveryCopy,
} from '@visomi-stack/shared-db';
import { Session } from '@nive/web-angular/auth/session/session';

import { VaultSyncStatus } from '../vault/vault-sync-status';

import { VaultUnlockPaused, rejectedByVaultLimiter, retryAfter, waitForVaultRetry } from './vault-retry';

// Route providers are recreated during navigation. The server budget is shared across those routes.
type VaultCooldown = { until: number; pause: AbortController };
const cooldown = new WeakMap<AbortSignal, VaultCooldown>();
const activityCooldown = new WeakMap<AbortSignal, number>();
const retirementCooldown = new WeakMap<AbortSignal, number>();
const recoveryApprovals = new WeakMap<AbortSignal, Map<string, Promise<unknown>>>();

type RequestFence = <T>(start: () => Promise<T>) => Promise<T>;
type RequestOptions = {
  timeoutMs?: number;
  fence?: RequestFence;
  retirement?: boolean;
  pauseUnlock?: boolean;
  waitIfLimited?: boolean;
  onResponse?: (productAware: boolean) => void;
};
const requestFence = new HttpContextToken<RequestFence | undefined>(() => undefined);

/** Run after the auth interceptor has obtained a CSRF token, immediately before transport starts. */
export const vaultRequestFence: HttpInterceptorFn = (request, next) => {
  const fence = request.context.get(requestFence);

  if (!fence) {
    return next(request);
  }

  return new Observable((subscriber) => {
    void fence(async () => {
      if (!subscriber.closed) {
        next(request).subscribe(subscriber);
      }
    }).catch((error: unknown) => subscriber.error(error));
  });
};

/** Same-origin, non-transferable persistence calls; the existing interceptor supplies CSRF on mutations. */
@Service({ autoProvided: false })
export class DatabaseHttp {
  private readonly http = inject(HttpClient);
  private readonly session = inject(Session);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly syncStatus = inject(VaultSyncStatus);

  readonly waitForLimit = (delay: number, signal: AbortSignal, action = false): Promise<void> =>
    this.syncStatus.duringLimitWait(() => waitForVaultRetry(delay, signal), action);

  async vault(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    method = body === undefined ? 'GET' : 'POST',
    options?: number | RequestOptions,
  ): Promise<unknown> {
    const session = this.session.cancellation();
    const approval = method === 'GET' ? recoveryApprovals.get(session)?.get(path) : undefined;

    if (approval) {
      // Read the committed roster even if the approval response fails or is lost.
      await approval.catch(() => undefined);

      session.throwIfAborted();
    }

    if (this.destroyRef.destroyed) {
      throw new VaultError('stale-operation');
    }

    const request = typeof options === 'number' ? { timeoutMs: options } : options;
    const response = await this.send(path, { body, signal, method, ...request, destroyRef: this.destroyRef });

    request?.onResponse?.(hasVaultProductProtocol(response.headers));

    return response.body;
  }

  /** A directory read for an open vault can finish after the originating route is destroyed. */
  async readOpenVaultDirectory(
    query: URLSearchParams,
    signal: AbortSignal,
    onResponse?: RequestOptions['onResponse'],
  ): Promise<unknown> {
    const response = await this.send(`/workspaces?${query}`, { signal, method: 'GET' });

    onResponse?.(hasVaultProductProtocol(response.headers));

    return response.body;
  }

  async approveRecovery(path: string, body: MembershipRecord & { recoveryCopy: RecoveryCopy }): Promise<unknown> {
    const session = this.session.cancellation();
    const approvals = recoveryApprovals.get(session) ?? new Map<string, Promise<unknown>>();
    const roster = `${path}/devices`;

    recoveryApprovals.set(session, approvals);

    // The user already confirmed the backup. Let this write finish across route changes in the same session.
    const approval = this.send(`${roster}/approve`, { body, method: 'POST', waitIfLimited: true }).then(
      (response) => response.body,
    );

    approvals.set(roster, approval);

    try {
      const result = await approval;

      return result;
    } finally {
      if (approvals.get(roster) === approval) {
        approvals.delete(roster);
      }
    }
  }

  private async send(
    path: string,
    {
      body,
      signal,
      method,
      timeoutMs,
      fence,
      retirement,
      pauseUnlock,
      waitIfLimited,
      destroyRef,
    }: RequestOptions & { body?: unknown; signal?: AbortSignal; method: string; destroyRef?: DestroyRef },
  ): Promise<HttpResponse<unknown>> {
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
    const removeDestroy = destroyRef?.onDestroy(cancel);

    try {
      const send = () =>
        this.request(path, method, body, {
          session: current,
          signal: controller.signal,
          timeoutMs,
          fence,
          retirement,
          pauseUnlock,
          waitIfLimited,
        });
      const result = await send().catch((error: unknown) => {
        if (!waitIfLimited || !rejectedByVaultLimiter(error)) {
          throw error;
        }

        // This response comes from the guard before the operation runs. The normal
        // cooldown and custody fence apply again to the deferred send.
        return send();
      });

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
      removeDestroy?.();
    }
  }

  private async request(
    path: string,
    method: string,
    body: unknown,
    {
      session,
      signal,
      timeoutMs = 15_000,
      fence,
      retirement,
      pauseUnlock,
      waitIfLimited,
    }: RequestOptions & { session: AbortSignal; signal: AbortSignal },
  ) {
    const activity = isSyncActivityRequest({ method, path });
    const budget = activity ? activityCooldown : undefined;

    if (retirement && Math.max(remainingCooldown(session), remainingCooldown(session, retirementCooldown)) > 0) {
      return Promise.reject(new HttpErrorResponse({ status: 429 }));
    }

    for (let delay = remainingCooldown(session, budget); delay > 0; delay = remainingCooldown(session, budget)) {
      if (pauseUnlock) {
        throw new VaultUnlockPaused(Date.now() + delay);
      }

      await (activity ? waitForVaultRetry(delay, signal) : this.waitForLimit(delay, signal, waitIfLimited));
    }

    signal.throwIfAborted();
    const context = new HttpContext().set(requestFence, fence);
    const request = this.http.request<unknown>(method, `/api/vault${path}`, {
      body,
      context,
      observe: 'response',
      transferCache: false,
      headers: { [vaultProductHeader]: vaultProductProtocol },
    });

    try {
      const response = await firstValueFrom(
        request.pipe(timeout({ first: timeoutMs }), takeUntil(fromEvent(signal, 'abort'))),
      );

      return response;
    } catch (error) {
      if (error instanceof HttpErrorResponse && error.status === 429 && !session.aborted) {
        const retryAt = recordCooldown(
          session,
          Date.now() + retryAfter(error),
          retirement ? retirementCooldown : budget,
        );

        if (pauseUnlock) {
          throw new VaultUnlockPaused(retryAt);
        }
      }

      if (error instanceof TimeoutError) {
        return Promise.reject(new HttpErrorResponse({ status: 0 }));
      }

      throw error;
    }
  }
}

/** Aborts when ordinary vault requests begin respecting a server pause. */
export function vaultRateLimit(session: AbortSignal): AbortSignal {
  return vaultCooldown(session).pause.signal;
}

function vaultCooldown(session: AbortSignal): VaultCooldown {
  const current = cooldown.get(session);

  if (current && (!current.pause.signal.aborted || current.until > Date.now())) {
    return current;
  }

  const next = { until: 0, pause: new AbortController() };

  cooldown.set(session, next);

  return next;
}

function recordCooldown(session: AbortSignal, until: number, isolated?: WeakMap<AbortSignal, number>): number {
  // Activity and background device removal leave the ordinary sync queue available.
  if (isolated) {
    const retryAt = Math.max(isolated.get(session) ?? 0, until);

    isolated.set(session, retryAt);

    return retryAt;
  }

  const limit = vaultCooldown(session);

  limit.until = Math.max(limit.until, until);

  if (limit.until > Date.now()) {
    limit.pause.abort();
  }

  return limit.until;
}

function remainingCooldown(session: AbortSignal, isolated?: WeakMap<AbortSignal, number>): number {
  const until = isolated ? isolated.get(session) : cooldown.get(session)?.until;

  return (until ?? 0) - Date.now();
}

function validPath(path: string): boolean {
  return path.startsWith('/') && !path.startsWith('//');
}
