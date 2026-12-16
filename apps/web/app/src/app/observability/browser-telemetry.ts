import { DOCUMENT } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { DestroyRef, InjectionToken, Service, inject } from '@angular/core';

import { sessionLoss } from './session-loss';

import {
  appVisitPage,
  type BrowserErrorCode,
  type BrowserFlow,
  type BrowserOutcome,
  type BrowserUsageEvent,
  type ProductFlow,
  type ProductPhase,
  type createBrowserReporter,
} from '@visomi-stack/web-shared-observability';
import { trackVisits } from '@visomi-stack/web-shared-observability/visits';

const verificationPaths = {
  email_verify: ['/auth/verify-email'],
  signin_password: ['/auth/sign-in/verify'],
  signin_google: ['/auth/google/verify-email'],
  recovery: ['/auth/recovery/verify', '/auth/recovery/enroll', '/auth/reset-password'],
} satisfies Partial<Record<BrowserFlow, string[]>>;

const usageRoutes = [
  [/^\/(?:home|foundations)$/, 'app_opened'],
  [/^\/(?:auth|account|security)(?:\/|$)/, 'auth_opened'],
  [/^\/vault(?:\/|$)/, 'vault_opened'],
  [/^\/household$/, 'household_opened'],
  [/^\/welcome\/agent$/, 'onboarding_agent_opened'],
  [/^\/admin\/observability$/, 'observability_opened'],
] as const satisfies readonly [RegExp, BrowserUsageEvent][];

type ActivityTimer = NonNullable<ReturnType<ReturnType<typeof createBrowserReporter>['activityTimer']>>;

function isCancellation(value: unknown): boolean {
  return (
    value === 'AbortError' ||
    value === 'NotAllowedError' ||
    value === 'cancelled' ||
    value === 'stale-operation' ||
    value === 'ERROR_CEREMONY_ABORTED'
  );
}

export function activityFailure(error: unknown, signal?: AbortSignal): BrowserOutcome {
  try {
    if (signal?.aborted) {
      return 'cancelled';
    }

    if (error instanceof Error && isCancellation(error.name)) {
      return 'cancelled';
    }

    const cause = error instanceof Error ? error.cause : undefined;

    if (cause instanceof Error && isCancellation(cause.name)) {
      return 'cancelled';
    }

    if (typeof error === 'object' && error !== null && 'code' in error && isCancellation(error.code)) {
      return 'cancelled';
    }
  } catch {
    // A thrown object can expose getters. Telemetry must preserve the original failure.
  }

  return 'error';
}

export function measureFlow<T>(
  telemetry: BrowserTelemetry | null,
  flow: BrowserFlow,
  work: () => Promise<T>,
  pending?: (value: T) => boolean,
): Promise<T> {
  return telemetry ? telemetry.measureFlow(flow, work, pending) : work();
}

// The browser entrypoint owns initialization; SSR never receives a reporter.
export const BROWSER_ERROR_REPORTER = new InjectionToken<ReturnType<typeof createBrowserReporter>>(
  'BrowserErrorReporter',
);

@Service({ autoProvided: false })
export class BrowserTelemetry {
  private readonly reporter = inject(BROWSER_ERROR_REPORTER, { optional: true });
  private readonly destroyRef = inject(DestroyRef);
  private readonly browser = inject(DOCUMENT).defaultView;

  private readonly router = this.reporter && inject(Router);
  private readonly pendingFlows = new Map<keyof typeof verificationPaths, ActivityTimer>();

  private activityScope = new AbortController();
  private readonly loss =
    this.reporter &&
    this.browser &&
    sessionLoss(
      () => this.browser!.sessionStorage,
      () => Boolean(this.reporter?.consent.permit()),
      () => {
        if (!this.activityScope.signal.aborted && this.browser?.navigator.onLine) {
          void this.reporter?.sendActivity({ kind: 'session_lost' });
        }
      },
    );

  private lastUsageEvent?: BrowserUsageEvent;
  private readonly consentChange = this.reporter?.consent.subscribe(() => {
    this.loss?.refresh();

    if (this.reporter?.consent.permit()) {
      return;
    }

    this.lastUsageEvent = undefined;
    this.pendingFlows.clear();
  });

  private visits?: ReturnType<typeof trackVisits>;

  private readonly navigation = this.router?.events.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((event) => {
    if (!(event instanceof NavigationEnd) || !this.browser || !this.reporter) {
      return;
    }

    const path = event.urlAfterRedirects.split(/[;?#]/, 1)[0].replace(/\/$/, '');

    if (path === '/auth/sign-in') {
      this.loss?.signIn();
    }

    for (const [flow, timer] of this.pendingFlows) {
      if (!verificationPaths[flow].includes(path)) {
        this.pendingFlows.delete(flow);
        void timer({ kind: 'flow', flow, outcome: 'cancelled' });
      }
    }

    if (this.reporter.consent.permit()) {
      const usage = usageRoutes.find(([pattern]) => pattern.test(path))?.[1];

      if (usage && usage !== this.lastUsageEvent) {
        this.usage(usage);
      }

      this.lastUsageEvent = usage;
    }

    if (this.visits) {
      this.visits.update();
    } else {
      this.visits = trackVisits(this.browser, this.reporter.consent, appVisitPage);
    }
  });
  private readonly cleanup = this.destroyRef.onDestroy(() => {
    this.consentChange?.();
    this.visits?.stop();
    this.reporter?.stop();
    this.reporter?.consent.stop();
  });

  timer(): ActivityTimer | undefined {
    const { signal } = this.activityScope;
    const available = () => !signal.aborted && this.browser?.navigator.onLine === true;
    const timer = available() && this.reporter?.activityTimer();

    return timer ? (activity) => (available() ? timer(activity) : undefined) : undefined;
  }

  usage(event: BrowserUsageEvent): void {
    if (!this.activityScope.signal.aborted && this.browser?.navigator.onLine) {
      void this.reporter?.sendActivity({ kind: 'usage', event });
    }
  }

  featureOpened(feature: ProductFlow): void {
    if (!this.activityScope.signal.aborted && this.browser?.navigator.onLine) {
      void this.reporter?.sendActivity({ kind: 'product_usage', feature, event: 'opened' });
    }
  }

  productPhase<F extends ProductFlow>(flow: F, phase: ProductPhase<F>) {
    const permit = this.reporter?.consent.permit();
    const timer = this.timer();
    let ended = false;

    return (outcome: BrowserOutcome, finished = false): void => {
      if (ended) {
        return;
      }

      ended = true;
      const sent = timer?.({ kind: 'product_flow', flow, phase, outcome });

      if (sent && finished && outcome === 'success') {
        void this.reporter?.sendActivity({ kind: 'product_usage', feature: flow, event: 'finished' }, permit);
      }
    };
  }

  sessionAuthenticated(active: boolean): void {
    if (this.activityScope.signal.aborted) {
      this.activityScope = new AbortController();
    }

    this.loss?.session(active);
  }

  suspendSessionActivity(): void {
    this.activityScope.abort();
    this.lastUsageEvent = undefined;
    this.pendingFlows.clear();
    this.loss?.reset();
  }

  explicitLogout(): void {
    this.loss?.reset();
  }

  async measureFlow<T>(flow: BrowserFlow, work: () => Promise<T>, pending?: (value: T) => boolean): Promise<T> {
    const continuing = Object.hasOwn(verificationPaths, flow) ? (flow as keyof typeof verificationPaths) : undefined;
    const previous = continuing && this.pendingFlows.get(continuing);

    if (continuing) {
      this.pendingFlows.delete(continuing);
    }

    const timer = previous ?? this.timer();

    try {
      const result = await work();

      if (timer && continuing && pending?.(result)) {
        this.pendingFlows.set(continuing, timer);
      } else {
        void timer?.({ kind: 'flow', flow, outcome: 'success' });
      }

      return result;
    } catch (error) {
      void timer?.({ kind: 'flow', flow, outcome: activityFailure(error) });

      throw error;
    }
  }

  report(code: Exclude<BrowserErrorCode, 'request_failed'>, error?: unknown): void {
    void this.reporter?.report(code, error);
  }
}
