import { makeStateKey, type Signal } from '@angular/core';

import type { AuthRenderContext, Providers, SessionSnapshot, SessionStatus, SessionView } from './models';

export const initialSessionState = makeStateKey<AuthRenderContext>('auth-initial-session');
export const anonymousSession: SessionSnapshot = {
  authenticated: false,
  user: null,
  access: 'anonymous',
  method: null,
  nextStep: null,
};

export function isFullSession(status: SessionStatus, snapshot: SessionSnapshot): boolean {
  return status === 'ready' && snapshot.access === 'full' && snapshot.user?.emailVerified === true;
}

export function isAdminSession(session: Session): boolean {
  return session.full() && session.user()?.role === 'admin' && session.snapshot().method !== 'local-agent';
}

export function localVaultOwner(session: Session, allowOffline = true): string | undefined {
  if (session.full()) {
    return session.user()?.id;
  }

  return allowOffline ? session.offlineOwnerId?.() : undefined;
}

export abstract class Session {
  abstract readonly snapshot: Signal<SessionSnapshot>;
  abstract readonly status: Signal<SessionStatus>;
  abstract readonly full: Signal<boolean>;
  abstract readonly signInRequired?: Signal<'signed-out' | 'unknown' | null>;
  abstract readonly offlineOwnerId?: Signal<string | undefined>;
  abstract readonly user: Signal<SessionSnapshot['user']>;
  abstract readonly providers: Signal<Providers | null>;
  abstract readonly providersLoading: Signal<boolean>;
  abstract readonly cancellation: Signal<AbortSignal>;
  abstract readonly operationVersion: Signal<number>;

  abstract load(force?: boolean): Promise<void>;

  abstract loadProviders(): Promise<void>;

  abstract token(): Promise<string>;

  abstract accept(result: SessionView, broadcast?: boolean): void;

  abstract clear(): void;

  abstract invalidateToken(): void;

  forgetOfflineEligibility?(): void;

  abstract invalidate(): Promise<void>;

  abstract cancelOperations(): void;
}
