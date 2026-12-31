import { DOCUMENT, Location } from '@angular/common';
import { DestroyRef, Injector, Service, afterNextRender, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, NavigationError, Router } from '@angular/router';
import { SwUpdate } from '@angular/service-worker';
import { BrowserErrors } from '@nive/web-angular/observability/browser-errors';
import { DocumentNavigation } from '@nive/web-angular/shared/document-navigation';

const checkIntervalMs = 5 * 60_000;
const checkCooldownMs = 1_000;
const departureMs = 10_000;
const attemptKey = (version: string) => `nive:app-update:${version}`;

function isMissingChunk(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'ChunkLoadError' ||
      /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|loading chunk [\w-]+ failed/i.test(
        error.message,
      ))
  );
}

@Service()
export class AppUpdates {
  private readonly document = inject(DOCUMENT);
  private readonly worker = inject(SwUpdate, { optional: true });
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly documentNavigation = inject(DocumentNavigation);
  private readonly destroyRef = inject(DestroyRef);

  private readonly version = signal<string | null>(null);
  private readonly recovery = signal<{ url: string | null } | null>(null);
  private readonly leaving = signal(false);
  private readonly online = signal(true);
  private readonly visible = signal(false);

  private readonly view = this.document.defaultView;
  private readonly routerEvents = this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
    if (event instanceof NavigationError) {
      this.inspect(event.error, event.url);
    } else if (event instanceof NavigationEnd && this.recovery()?.url) {
      this.recovery.set({ url: null });
    }
  });
  private readonly versionUpdates = this.worker?.versionUpdates.pipe(takeUntilDestroyed()).subscribe((event) => {
    if (event.type === 'VERSION_READY') {
      this.version.set(event.latestVersion.hash);
    }
  });
  private readonly unrecoverable = this.worker?.unrecoverable
    .pipe(takeUntilDestroyed())
    .subscribe(() => this.recover());

  private checking = false;
  private lastCheck = -Infinity;

  readonly available = computed(() => (this.version() ?? this.recovery()) !== null && !this.departing());
  readonly canApply = computed(() => this.available() && this.online() && this.visible());
  readonly canApplyAutomatically = computed(() => this.canApply() && this.version() !== null && !this.recovery());

  reload(automatic: boolean): void {
    const version = this.version();
    const view = this.view;

    if (
      !view ||
      !(automatic ? this.canApplyAutomatically() : this.canApply()) ||
      !view.navigator.onLine ||
      this.document.visibilityState !== 'visible'
    ) {
      return;
    }

    if (version && !this.recordAttempt(view, version, automatic)) {
      return;
    }

    const retry = this.retryUrl(view);

    this.leaving.set(true);

    try {
      if (retry && (retry.pathname !== view.location.pathname || retry.search !== view.location.search)) {
        view.location.assign(retry.href);
      } else {
        if (retry && retry.hash !== view.location.hash) {
          view.history.replaceState(view.history.state, '', retry.href);
        }

        view.location.reload();
      }
    } catch {
      this.leaving.set(false);
    }
  }

  inspect(error: unknown, url?: string): void {
    if (this.view?.navigator?.onLine && isMissingChunk(error)) {
      this.recover(url);
    }
  }

  private retryUrl(view: Window): URL | null {
    const url = this.recovery()?.url;

    if (!url?.startsWith('/') || /^\/[/\\]/.test(url)) {
      return null;
    }

    const target = new URL(this.location.prepareExternalUrl(url), view.location.origin);
    const base = this.location.prepareExternalUrl('/');

    return target.origin === view.location.origin && target.pathname.startsWith(base) ? target : null;
  }

  private recordAttempt(view: Window, target: string, automatic: boolean): boolean {
    try {
      if (automatic && view.sessionStorage.getItem(attemptKey(target)) !== null) {
        return false;
      }

      view.sessionStorage.setItem(attemptKey(target), 'attempted');

      return true;
    } catch {
      // Without a marker that survives navigation, require an explicit reload.
      return !automatic;
    }
  }

  private departing(): boolean {
    return this.leaving() || this.documentNavigation.pending();
  }

  private recover(url?: string): void {
    if (!this.departing()) {
      this.recovery.update((previous) => ({ url: url ?? previous?.url ?? null }));
    }
  }

  private readonly start = afterNextRender(() => {
    const view = this.view;

    if (!view) {
      return;
    }

    const events = new AbortController();
    const { signal: lifetime } = events;
    const serviceWorker = view.navigator.serviceWorker;
    let checkOnReturn = false;
    const refresh = (foreground = false) => {
      if (lifetime.aborted) {
        return;
      }

      const online = view.navigator.onLine;
      const visible = this.document.visibilityState === 'visible';

      this.online.set(online);
      this.visible.set(visible);

      if (!online || !visible || !serviceWorker?.controller || !this.worker?.isEnabled) {
        return;
      }

      if (this.checking) {
        checkOnReturn ||= foreground;

        return;
      }

      const now = view.performance.now();

      if (!foreground && now - this.lastCheck < checkCooldownMs) {
        return;
      }

      this.lastCheck = now;
      this.checking = true;

      void this.worker
        .checkForUpdate()
        .catch(() => undefined)
        .finally(() => {
          this.checking = false;

          if (!checkOnReturn) {
            return;
          }

          // The previous request may have read the manifest before the app returned.
          checkOnReturn = false;
          refresh(true);
        });
    };
    const check = () => refresh();

    this.document.addEventListener('visibilitychange', () => refresh(true), { signal: lifetime });
    for (const event of ['online', 'offline']) {
      view.addEventListener(event, check, { signal: lifetime });
    }

    let departure: number | undefined;

    // Browsers can reject outstanding imports before pagehide.
    for (const event of ['beforeunload', 'pagehide']) {
      view.addEventListener(
        event,
        () => {
          this.leaving.set(true);
          view.clearTimeout(departure);
          // Mail links and canceled navigations also announce a departure but keep this document.
          departure = view.setTimeout(() => this.leaving.set(false), departureMs);
        },
        { signal: lifetime },
      );
    }

    view.addEventListener(
      'pageshow',
      (event) => {
        if (!event.persisted) {
          return;
        }

        this.leaving.set(false);
        refresh(true);
      },
      { signal: lifetime },
    );

    serviceWorker?.addEventListener('controllerchange', check, { signal: lifetime });

    const timer = this.worker?.isEnabled ? view.setInterval(check, checkIntervalMs) : undefined;

    this.destroyRef.onDestroy(() => {
      events.abort();
      view.clearInterval(timer);
      view.clearTimeout(departure);
    });

    refresh();
  });
}

@Service({ autoProvided: false })
export class UpdateBrowserErrors extends BrowserErrors {
  private readonly injector = inject(Injector);

  override handleError(error: unknown): void {
    if (isMissingChunk(error)) {
      // Angular needs ErrorHandler before it can create AppUpdates' render hook.
      this.injector.get(AppUpdates).inspect(error);
    }

    super.handleError(error);
  }
}
