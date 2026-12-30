import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injector, Service, afterNextRender, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationError, Router } from '@angular/router';
import { SwUpdate } from '@angular/service-worker';
import { BrowserErrors } from '@nive/web-angular/observability/browser-errors';

const checkIntervalMs = 5 * 60_000;
const checkCooldownMs = 1_000;
const recovery = 'recovery';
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
  private readonly destroyRef = inject(DestroyRef);

  private readonly target = signal<string | null>(null);
  private readonly leaving = signal(false);
  private readonly online = signal(true);
  private readonly visible = signal(false);

  private readonly view = this.document.defaultView;
  private readonly onNavigationError = this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
    if (event instanceof NavigationError) {
      this.inspect(event.error);
    }
  });
  private readonly versionUpdates = this.worker?.versionUpdates.pipe(takeUntilDestroyed()).subscribe((event) => {
    if (event.type === 'VERSION_READY') {
      this.target.set(event.latestVersion.hash);
    }
  });
  private readonly unrecoverable = this.worker?.unrecoverable
    .pipe(takeUntilDestroyed())
    .subscribe(() => this.recover());

  private checking = false;
  private lastCheck = -Infinity;

  readonly available = computed(() => this.target() !== null && !this.leaving());
  readonly canApply = computed(() => this.available() && this.online() && this.visible());

  reload(automatic: boolean): void {
    const target = this.target();
    const view = this.view;

    if (!view || !target || !this.canApply() || !view.navigator.onLine || this.document.visibilityState !== 'visible') {
      return;
    }

    if (!this.recordAttempt(view, target, automatic)) {
      return;
    }

    this.leaving.set(true);

    try {
      view.location.reload();
    } catch {
      this.leaving.set(false);
    }
  }

  inspect(error: unknown): void {
    if (this.view?.navigator?.onLine && isMissingChunk(error)) {
      this.recover();
    }
  }

  private recordAttempt(view: Window, target: string, automatic: boolean): boolean {
    try {
      if (automatic && view.sessionStorage.getItem(attemptKey(target)) !== null) {
        return false;
      }

      view.sessionStorage.setItem(attemptKey(target), 'attempted');
      // If the next document also fails, leave recovery under the user's control.
      view.sessionStorage.setItem(attemptKey(recovery), 'attempted');

      return true;
    } catch {
      // Without a marker that survives navigation, require an explicit reload.
      return !automatic;
    }
  }

  private recover(): void {
    this.target.update((target) => target ?? recovery);
  }

  private readonly start = afterNextRender(() => {
    const view = this.view;

    if (!view) {
      return;
    }

    const events = new AbortController();
    const { signal: lifetime } = events;
    const serviceWorker = view.navigator.serviceWorker;
    const refresh = () => {
      const online = view.navigator.onLine;
      const visible = this.document.visibilityState === 'visible';

      this.online.set(online);
      this.visible.set(visible);

      if (!online || !visible || !serviceWorker?.controller || !this.worker?.isEnabled || this.checking) {
        return;
      }

      const now = view.performance.now();

      if (now - this.lastCheck < checkCooldownMs) {
        return;
      }

      this.lastCheck = now;
      this.checking = true;

      void this.worker
        .checkForUpdate()
        .catch(() => undefined)
        .finally(() => {
          this.checking = false;
        });
    };

    this.document.addEventListener('visibilitychange', refresh, { signal: lifetime });
    for (const event of ['online', 'offline']) {
      view.addEventListener(event, refresh, { signal: lifetime });
    }
    view.addEventListener(
      'pageshow',
      (event) => {
        if (!event.persisted) {
          return;
        }

        this.leaving.set(false);
        refresh();
      },
      { signal: lifetime },
    );

    serviceWorker?.addEventListener('controllerchange', refresh, { signal: lifetime });

    const timer = this.worker?.isEnabled ? view.setInterval(refresh, checkIntervalMs) : undefined;

    this.destroyRef.onDestroy(() => {
      events.abort();
      view.clearInterval(timer);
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
