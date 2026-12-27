import { DOCUMENT } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import {
  DestroyRef,
  InjectionToken,
  Service,
  TransferState,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import { watchReconciliation } from '../../shared/realtime/watch-reconciliation';
import { SurfaceLinks } from '../../shared/surface-links';
import { webSurface } from '../../shared/web-surface';
import { clearChangeProofStorage } from '../shared/change-proof/storage';

import { isSession } from './models';
import type { SessionSnapshot, SessionStatus, SessionView, Providers } from './models';
import { SESSION_NOTICES } from './session-notices';
import { OfflineEligibility } from './offline-eligibility';
import { type Session, anonymousSession, initialSessionState, isFullSession } from './session';

export const OFFLINE_ELIGIBILITY_KEY = new InjectionToken<string>('OfflineEligibilityKey');

@Service({ autoProvided: false })
export class BrowserSession implements Session {
  private readonly http = inject(HttpClient);
  private readonly transfer = inject(TransferState);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly realtime = inject(SESSION_NOTICES, { optional: true });
  private readonly router = inject(Router, { optional: true });
  private readonly links = inject(SurfaceLinks);

  private readonly value = signal<SessionSnapshot>(anonymousSession);
  private readonly state = signal<SessionStatus>('loading');
  private readonly endReason = signal<'signed-out' | 'unknown' | null>(null);
  private readonly offlineOwner = signal<string | undefined>(undefined);
  private readonly capabilities = signal<Providers | null>(null);
  private readonly providerLoading = signal(true);
  private readonly cancellationScope = signal(new AbortController());
  private readonly transition = signal(0);
  private readonly realtimeGeneration = signal(0);
  private readonly rendered = signal(false);

  readonly full = computed(() => isFullSession(this.state(), this.value()));

  private readonly realtimeSession = computed(() =>
    this.realtime && this.rendered() && this.full() ? this.realtimeGeneration() : null,
  );

  private readonly eligibility = new OfflineEligibility(
    this.document.defaultView,
    inject(OFFLINE_ELIGIBILITY_KEY, { optional: true }) ?? undefined,
  );
  private readonly available = this.restoreInitialSession();
  private readonly cleanup = this.destroyRef.onDestroy(() => this.dispose());

  private csrfToken: string | null = null;
  private revision = 0;
  private pending: Promise<void> | null = null;
  private providerRequest: Promise<void> | null = null;
  private channel: BroadcastChannel | null = null;
  private expiryTimer: number | undefined;
  private destroyed = false;

  readonly user = computed(() => this.value().user);
  readonly cancellation = computed(() => this.cancellationScope().signal);
  readonly providersLoading = computed(() => this.available && this.providerLoading());

  readonly snapshot = this.value.asReadonly();
  readonly signInRequired = this.endReason.asReadonly();
  readonly offlineOwnerId = this.offlineOwner.asReadonly();
  readonly status = this.state.asReadonly();
  readonly providers = this.capabilities.asReadonly();
  readonly operationVersion = this.transition.asReadonly();

  async load(force = false): Promise<void> {
    if (!this.available || this.destroyed) {
      return;
    }

    if (this.pending) {
      return this.pending;
    }

    if (!force && ['ready', 'offline', 'no-connection'].includes(this.state())) {
      return;
    }

    const revision = this.revision;
    const pending = firstValueFrom(
      this.http
        .get<SessionView>('/api/auth/session', { transferCache: false })
        .pipe(takeUntilDestroyed(this.destroyRef)),
    )
      .then((result) => {
        if (!isSession(result)) {
          throw new Error('authentication_response_invalid');
        }

        if (this.revision === revision && !this.destroyed) {
          this.accept(result, false);
        }
      })
      .catch((error: unknown) => {
        if (this.revision === revision && !this.destroyed) {
          this.loadFailed(error);
        }
      })
      .finally(() => {
        if (this.pending === pending) {
          this.pending = null;
        }
      });

    this.pending = pending;

    return pending;
  }

  async loadProviders(): Promise<void> {
    if (!this.available || this.destroyed || this.capabilities() || this.offlineOwner()) {
      return;
    }

    if (this.providerRequest) {
      return this.providerRequest;
    }

    this.providerLoading.set(true);
    this.providerRequest = firstValueFrom(
      this.http
        .get<Providers>('/api/auth/providers', { transferCache: false })
        .pipe(takeUntilDestroyed(this.destroyRef)),
    )
      .then((result) => {
        if (!this.destroyed) {
          this.capabilities.set(result);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.providerRequest = null;
        this.providerLoading.set(false);
      });

    return this.providerRequest;
  }

  async token(): Promise<string> {
    if (this.state() === 'offline' || this.state() === 'no-connection') {
      throw new Error('authentication_unavailable');
    }

    if (!this.csrfToken || this.state() !== 'ready') {
      await this.load(true);
    }

    // A read already in flight may have been invalidated by logout or another tab.
    if (!this.csrfToken && this.state() === 'ready') {
      await this.load(true);
    }

    if (!this.csrfToken || this.state() !== 'ready') {
      throw new Error('authentication_unavailable');
    }

    return this.csrfToken;
  }

  accept(result: SessionView, broadcast = true): void {
    if (this.destroyed) {
      return;
    }

    const offlineOwner = this.offlineOwner();
    const { authenticated, user, access, method, nextStep } = result;
    const fullOwner = isFullSession('ready', result) ? user?.id : undefined;
    const leavingOfflineVault = offlineOwner !== undefined && fullOwner !== offlineOwner;

    this.observeSessionEnd(authenticated, Boolean(offlineOwner), user);
    this.acceptTransition(result, broadcast, fullOwner);

    this.revision++;
    this.csrfToken = result.csrfToken;

    this.eligibility.update(fullOwner);
    this.stopOffline();
    this.value.set(offlineOwner && !fullOwner ? anonymousSession : { authenticated, user, access, method, nextStep });
    this.state.set('ready');

    if (leavingOfflineVault) {
      this.leavePersonal();
    }

    if (this.rendered() && this.value().access === 'anonymous') {
      void this.loadProviders();
    }

    if (broadcast) {
      this.channel?.postMessage('session-changed');
    }
  }

  clear(): void {
    this.clearSession();
    this.channel?.postMessage('session-logged-out');
  }

  invalidateToken(): void {
    this.csrfToken = null;
  }

  forgetOfflineEligibility(): void {
    this.eligibility.update();
    this.revision++;
  }

  async invalidate(): Promise<void> {
    const offlineOwner = this.offlineOwner();

    this.cancelOperations();
    this.revision++;
    this.csrfToken = null;
    this.eligibility.update();
    this.stopOffline();
    this.state.set('loading');

    if (this.pending) {
      await this.pending;
    }

    await this.load(true);

    if (!offlineOwner || this.full()) {
      return;
    }

    this.value.set(anonymousSession);
    this.leavePersonal();
  }

  cancelOperations(): void {
    const previous = this.cancellationScope();

    this.transition.update((version) => version + 1);
    this.revision++;

    if (!this.destroyed) {
      this.cancellationScope.set(new AbortController());
    }

    previous.abort();
  }

  private clearSession(): void {
    clearChangeProofStorage(this.document.defaultView);
    this.cancelOperations();
    this.revision++;
    this.csrfToken = null;
    this.eligibility.update();
    this.stopOffline();
    this.value.set(anonymousSession);
    this.state.set('ready');

    if (this.rendered()) {
      void this.loadProviders();
    }
  }

  private observeSessionEnd(authenticated: boolean, wasOffline: boolean, user: SessionView['user']): void {
    const previous = this.value();

    if (previous.user && previous.user.id !== user?.id) {
      clearChangeProofStorage(this.document.defaultView);
    }

    if (authenticated) {
      this.endReason.set(null);
    } else if (previous.authenticated || wasOffline) {
      this.endReason.update((reason) => reason ?? 'unknown');
    }
  }

  private acceptTransition(result: SessionView, broadcast: boolean, fullOwner: string | undefined): void {
    const offlineOwner = this.offlineOwner();

    if (offlineOwner) {
      if (offlineOwner !== fullOwner) {
        this.cancelOperations();
      }

      return;
    }

    const previous = this.value();
    const changedUser = previous.user?.id !== result.user?.id;
    const rotated = this.csrfToken !== null && this.csrfToken !== result.csrfToken;

    if (!broadcast && changedUser) {
      this.cancelOperations();
    } else if (broadcast || previous.access !== result.access || changedUser || rotated) {
      this.transition.update((version) => version + 1);
    }

    if (broadcast || changedUser || rotated) {
      this.realtimeGeneration.update((value) => value + 1);
    }
  }

  private restoreInitialSession(): boolean {
    const initial = this.transfer.get(initialSessionState, null);

    if (!initial) {
      return true;
    }

    this.value.set(initial.session ?? anonymousSession);
    this.state.set(initial.available ? 'ready' : 'unavailable');
    this.transfer.remove(initialSessionState);

    if (initial.available) {
      this.eligibility.update(this.full() ? this.value().user?.id : undefined);
    }

    return initial.available;
  }

  private dispose(): void {
    this.destroyed = true;
    this.cancelOperations();
    this.stopOffline();
    this.channel?.close();
  }

  private async refreshRealtime(): Promise<void> {
    this.forgetOfflineEligibility();

    // A read already in progress may have observed the state before the notice.
    if (this.pending) {
      await this.pending;
    }

    await this.load(true);
  }

  private async revalidateOnReconnect(): Promise<void> {
    if (this.pending) {
      await this.pending;

      if (this.full()) {
        return;
      }
    }

    await this.load(true);
  }

  private loadFailed(error: unknown): void {
    if (error instanceof HttpErrorResponse && error.status === 0) {
      this.enterOffline();

      return;
    }

    if (error instanceof HttpErrorResponse && [401, 403].includes(error.status)) {
      const offline = this.offlineOwner();
      const wasEligible = Boolean(this.eligibility.read());

      if (this.value().authenticated || offline) {
        this.endReason.update((reason) => reason ?? 'unknown');
      }

      this.clearSession();

      if (offline) {
        this.leavePersonal();
      }

      if (wasEligible) {
        this.channel?.postMessage('session-changed');
      }

      return;
    }

    this.endLocalAccess('unavailable');
  }

  private enterOffline(): void {
    const ownerId = this.offlineOwner() ?? this.value().user?.id;
    const marker = this.eligibility.read();

    if (!marker || (ownerId && marker.ownerId !== ownerId)) {
      this.endLocalAccess('no-connection');

      return;
    }

    this.csrfToken = null;
    this.value.set(anonymousSession);
    this.offlineOwner.set(marker.ownerId);
    this.state.set('offline');
    this.scheduleExpiry(marker.expiresAt);
  }

  private scheduleExpiry(expiresAt: number): void {
    const view = this.document.defaultView;

    view?.clearTimeout(this.expiryTimer);
    this.expiryTimer = view?.setTimeout(
      () => this.enterOffline(),
      Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now())),
    );
  }

  private stopOffline(): void {
    this.document.defaultView?.clearTimeout(this.expiryTimer);
    this.offlineOwner.set(undefined);
  }

  private endLocalAccess(status: 'no-connection' | 'unavailable'): void {
    const offline = this.offlineOwner();

    this.csrfToken = null;

    if (offline || status === 'no-connection') {
      this.value.set(anonymousSession);
    }

    this.stopOffline();
    this.state.set(status);

    if (!offline) {
      return;
    }

    this.cancelOperations();
    this.leavePersonal();
  }

  private leavePersonal(): void {
    if (webSurface(this.document) === 'vault') {
      if (this.state() === 'no-connection') {
        void this.router?.navigate(['/vault/offline']);

        return;
      }

      if (this.links.origin('auth')) {
        this.document.defaultView?.location.replace(this.links.signIn('/personal'));

        return;
      }
    }

    void this.router?.navigate(['/auth/sign-in']);
  }

  private readonly syncRealtime = effect((onCleanup) => {
    if (this.realtimeSession() !== null) {
      onCleanup(this.realtime!.connectSession(() => void this.refreshRealtime()));
    }
  });

  private readonly recheckOfflineSession = effect((onCleanup) => {
    const view = this.document.defaultView;

    if (!view || !this.offlineOwner()) {
      return;
    }

    // The origin can become reachable without a browser online event.
    const watch = watchReconciliation(
      view,
      () => this.revalidateOnReconnect(),
      () => false,
    );

    onCleanup(watch.stop);
  });

  private readonly initialize = afterNextRender(() => {
    const view = this.document.defaultView;

    if (!view || !this.available) {
      return;
    }

    this.rendered.set(true);

    const refresh = () => {
      if (this.document.visibilityState !== 'hidden' && view.navigator.onLine) {
        void this.load(true);
      }
    };

    const online = () => void this.revalidateOnReconnect();
    const offline = () => {
      const route = this.router?.lastSuccessfulNavigation()?.finalUrl?.root.children['primary']?.segments[0]?.path;

      if (!this.full() || route !== 'personal') {
        return;
      }

      // Suspend server access immediately while keeping this account's open local custody.
      this.revision++;
      this.pending = null;
      this.enterOffline();
    };
    const storage = (event: StorageEvent) => {
      if (this.offlineOwner() && (event.key === this.eligibility.key || event.key === null)) {
        this.enterOffline();
      }
    };

    view.addEventListener('focus', refresh);
    view.addEventListener('online', online);
    view.addEventListener('offline', offline);
    view.addEventListener('storage', storage);

    if ('BroadcastChannel' in view) {
      try {
        this.channel = new BroadcastChannel('visomi-auth');
        this.channel.onmessage = (event: MessageEvent<unknown>) => {
          if (event.data === 'session-logged-out') {
            this.endReason.set('signed-out');
            this.clearSession();
            void this.invalidate();
          } else if (event.data === 'session-changed') {
            void this.invalidate();
          }
        };
      } catch {
        // Focus revalidation also works when the browser denies cross-tab channels.
        this.channel = null;
      }
    }

    this.destroyRef.onDestroy(() => {
      view.removeEventListener('focus', refresh);
      view.removeEventListener('online', online);
      view.removeEventListener('offline', offline);
      view.removeEventListener('storage', storage);
    });

    void this.load(true).then(() => {
      // Signed-in settings load provider options on demand.
      if (this.state() === 'ready' && !this.full()) {
        void this.loadProviders();
      }
    });
  });
}
