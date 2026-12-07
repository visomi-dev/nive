import { DOCUMENT } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { DestroyRef, Service, TransferState, afterNextRender, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';

import { BrowserTelemetry } from '../../observability/browser-telemetry';

import { isSession } from './models';
import type { SessionSnapshot, SessionStatus, SessionView, Providers } from './models';
import { BrowserRealtimeSession } from './browser-realtime-session';
import { type Session, anonymousSession, initialSessionState, isFullSession } from './session';

@Service({ autoProvided: false })
export class BrowserSession implements Session {
  private readonly http = inject(HttpClient);
  private readonly transfer = inject(TransferState);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });
  private readonly realtime = inject(BrowserRealtimeSession);

  private readonly value = signal<SessionSnapshot>(anonymousSession);
  private readonly state = signal<SessionStatus>('loading');
  private readonly capabilities = signal<Providers | null>(null);
  private readonly providerLoading = signal(true);
  private readonly cancellationScope = signal(new AbortController());
  private readonly transition = signal(0);
  private readonly realtimeGeneration = signal(0);
  private readonly rendered = signal(false);

  readonly full = computed(() => isFullSession(this.state(), this.value()));
  private readonly realtimeSession = computed(() =>
    this.rendered() && this.full() ? this.realtimeGeneration() : null,
  );

  private readonly available = this.restoreInitialSession();
  private readonly cleanup = this.destroyRef.onDestroy(() => this.dispose());

  private csrfToken: string | null = null;
  private revision = 0;
  private pending: Promise<void> | null = null;
  private providerRequest: Promise<void> | null = null;
  private channel: BroadcastChannel | null = null;
  private destroyed = false;

  readonly user = computed(() => this.value().user);
  readonly cancellation = computed(() => this.cancellationScope().signal);
  readonly providersLoading = computed(() => this.available && this.providerLoading());

  readonly snapshot = this.value.asReadonly();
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

    if (!force && this.state() === 'ready') {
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
      .catch(() => {
        if (this.revision === revision && !this.destroyed) {
          this.state.set('unavailable');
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
    if (!this.available || this.destroyed || this.capabilities()) {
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
    if (!this.csrfToken || this.state() !== 'ready') {
      await this.load(true);
    }

    // A read already in flight may have been invalidated by logout or another tab.
    if (!this.csrfToken && this.state() !== 'unavailable') {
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

    const previous = this.value();

    this.acceptTransition(previous, result, broadcast);

    this.revision++;
    this.csrfToken = result.csrfToken;
    const { authenticated, user, access, method, nextStep } = result;

    this.value.set({ authenticated, user, access, method, nextStep });
    this.state.set('ready');
    this.telemetry?.sessionAuthenticated(authenticated);

    if (this.rendered() && previous.access !== 'anonymous' && access === 'anonymous') {
      void this.loadProviders();
    }

    if (broadcast) {
      this.channel?.postMessage('session-changed');
    }
  }

  clear(): void {
    this.telemetry?.explicitLogout();
    this.cancelOperations();
    this.revision++;
    this.csrfToken = null;
    this.value.set(anonymousSession);
    this.state.set('ready');
    this.channel?.postMessage('session-logged-out');

    if (this.rendered()) {
      void this.loadProviders();
    }
  }

  invalidateToken(): void {
    this.csrfToken = null;
  }

  async invalidate(): Promise<void> {
    this.cancelOperations();
    this.revision++;
    this.csrfToken = null;
    this.state.set('loading');

    if (this.pending) {
      await this.pending;
    }

    await this.load(true);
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

  private acceptTransition(previous: SessionSnapshot, result: SessionView, broadcast: boolean): void {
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
    this.telemetry?.sessionAuthenticated(initial.session?.authenticated === true);
    this.state.set(initial.available ? 'ready' : 'unavailable');
    this.transfer.remove(initialSessionState);

    return initial.available;
  }

  private dispose(): void {
    this.destroyed = true;
    this.cancelOperations();
    this.channel?.close();
  }

  private async refreshRealtime(): Promise<void> {
    // A read already in progress may have observed the state before the notice.
    if (this.pending) {
      await this.pending;
    }

    await this.load(true);
  }

  private readonly syncRealtime = effect((onCleanup) => {
    if (this.realtimeSession() !== null) {
      onCleanup(this.realtime.connectSession(() => void this.refreshRealtime()));
    }
  });

  private readonly initialize = afterNextRender(() => {
    const view = this.document.defaultView;

    if (!view || !this.available) {
      return;
    }

    this.rendered.set(true);

    const refresh = () => {
      if (this.document.visibilityState !== 'hidden') {
        void this.load(true);
      }
    };

    view.addEventListener('focus', refresh);

    if ('BroadcastChannel' in view) {
      try {
        this.channel = new BroadcastChannel('visomi-auth');
        this.channel.onmessage = (event: MessageEvent<unknown>) => {
          if (event.data === 'session-logged-out') {
            this.telemetry?.explicitLogout();
          }

          if (event.data === 'session-changed' || event.data === 'session-logged-out') {
            void this.invalidate();
          }
        };
      } catch {
        // Focus revalidation also works when the browser denies cross-tab channels.
        this.channel = null;
      }
    }

    this.destroyRef.onDestroy(() => view.removeEventListener('focus', refresh));
    void this.load(true).then(() => {
      // Signed-in settings load provider options on demand.
      if (!this.full()) {
        void this.loadProviders();
      }
    });
  });
}
