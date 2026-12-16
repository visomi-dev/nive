import {
  browserActivityApplication,
  isBrowserActivity,
  maximumActivityDurationMs,
  type BrowserActivity,
  type BrowserActivityTiming,
} from './activity';
import type { createBrowserPerformance } from './performance';
import type { BrowserConsent } from './consent';
import type {
  BrowserApplication,
  BrowserErrorReport,
  BrowserLocation,
  BrowserTelemetryConfig,
  BrowserRouteMetric,
} from './contract';
import { browserScreen, describeBrowserError, type UnhandledErrorCode } from './error-description';
import { createPendingReports } from './pending-reports';
import { telemetryPost } from './transport';

export function browserLocation(
  error: unknown,
  origin: string,
  assets: BrowserTelemetryConfig['assets'],
  source?: { filename: string; lineno: number; colno: number },
): BrowserLocation | undefined {
  try {
    const candidates = source ? [`${source.filename}:${source.lineno}:${source.colno}`] : [];

    if (error instanceof Error && typeof error.stack === 'string') {
      candidates.push(...error.stack.slice(0, 8192).split('\n').slice(1, 9));
    }

    for (const candidate of candidates) {
      const location = reportedLocation(candidate, origin, assets);

      if (location) {
        return location;
      }
    }
  } catch {
    // Errors, including rejection values, may contain hostile getters. Reporting remains best effort.
  }

  return undefined;
}

function reportedLocation(
  candidate: string,
  origin: string,
  assets: BrowserTelemetryConfig['assets'],
): BrowserLocation | undefined {
  const match = candidate.match(/(https?:\/\/[^\s()]+):(\d+):(\d+)\)?$/);

  if (!match) {
    return undefined;
  }

  const url = new URL(match[1]);
  const asset = assets.find((entry) => entry.path === url.pathname);
  const line = Number(match[2]);
  const column = Number(match[3]);

  if (
    url.origin === origin &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password &&
    asset &&
    Number.isSafeInteger(line) &&
    Number.isSafeInteger(column) &&
    line > 0 &&
    column > 0
  ) {
    return { asset: asset.id, line, column };
  }

  return undefined;
}

export function createBrowserReporter(
  application: BrowserApplication,
  browser: Window,
  consent: BrowserConsent,
  options: { globalErrors?: boolean; documentPermit?: string | null } = {},
) {
  const transport = browser.fetch.bind(browser);
  let configuration: BrowserTelemetryConfig | undefined;
  let loading: Promise<void> | undefined;
  let refreshedAt = 0;
  let stopped = false;
  let windowStart = Date.now();
  let count = 0;
  const seen = new Set<string>();
  const captured = new WeakMap<object, Promise<void> | undefined>();
  const pending = createPendingReports();
  let sending = false;
  let performanceRuntime: ReturnType<typeof createBrowserPerformance> | undefined;
  let documentPermit = options.documentPermit === undefined ? consent.permit() : options.documentPermit;
  const performanceScreen = browserScreen(browser.location.pathname);
  const performanceAllowed = () => !stopped && Boolean(documentPermit) && consent.permit() === documentPermit;

  let activityGrant: { permit: string; controller: AbortController } | undefined;
  const unsubscribe = consent.subscribe(() => {
    if (activityGrant && consent.permit() !== activityGrant.permit) {
      activityGrant.controller.abort();
      activityGrant = undefined;
    }

    if (!performanceAllowed()) {
      documentPermit = undefined;
      performanceRuntime?.stop();
      performanceRuntime = undefined;
    }

    pending.refresh();
  });

  // Document timings include buffered measurements, so they require a grant at document startup.
  const performanceReady = (async () => {
    if (!performanceAllowed()) {
      return false;
    }

    const config = await currentConfiguration();

    if (!config || !performanceAllowed()) {
      return false;
    }

    const { createBrowserPerformance } = await import('./performance');

    if (!performanceAllowed()) {
      return false;
    }

    performanceRuntime = createBrowserPerformance(
      application,
      performanceScreen,
      browser,
      currentConfiguration,
      performanceAllowed,
    );

    return true;
  })().catch(() => false);

  async function currentConfiguration(): Promise<BrowserTelemetryConfig | undefined> {
    if (!loading || Date.now() - refreshedAt >= 240000) {
      refreshedAt = Date.now();
      configuration = undefined;
      loading = loadConfiguration();
    }

    await loading;

    return configuration;
  }

  async function loadConfiguration(): Promise<void> {
    try {
      const response = await transport('/telemetry/config', {
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        mode: 'same-origin',
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });

      if (!response.ok) {
        return;
      }

      const value = await response.json();

      if (
        typeof value?.token === 'string' &&
        value.token.length <= 1024 &&
        Array.isArray(value.assets) &&
        value.assets.length <= 512 &&
        value.assets.every(
          (asset: { path?: unknown; id?: unknown }) =>
            typeof asset?.path === 'string' &&
            asset.path.startsWith('/') &&
            typeof asset.id === 'string' &&
            /^[a-f0-9]{64}$/.test(asset.id),
        )
      ) {
        configuration = value;
      }
    } catch {
      // Configuration errors never produce further telemetry.
    }
  }

  async function send(errorReport: BrowserErrorReport, allowed: () => boolean, automatic: boolean): Promise<boolean> {
    try {
      if (Date.now() - windowStart >= 60000) {
        windowStart = Date.now();
        count = 0;
        seen.clear();
      }

      if (stopped || !allowed() || count >= 5) {
        return false;
      }

      count++;
      const config = await currentConfiguration();

      if (stopped || !config || !allowed()) {
        return false;
      }

      const body = JSON.stringify(errorReport);

      if (automatic && seen.has(body)) {
        return false;
      }

      if (automatic) {
        seen.add(body);
      }

      const response = await transport(`${browser.location.origin}/telemetry/errors`, {
        ...telemetryPost,
        headers: { 'content-type': 'application/json', 'x-browser-telemetry': config.token },
        body,
        signal: AbortSignal.timeout(3000),
      });

      return response.status === 202;
    } catch {
      // Telemetry failures never report themselves.
      return false;
    }
  }

  async function sendActivity(activity: BrowserActivity, permit = consent.permit()): Promise<void> {
    if (
      stopped ||
      !permit ||
      permit !== consent.permit() ||
      !isBrowserActivity(activity) ||
      browserActivityApplication(activity) !== application
    ) {
      return;
    }

    if (activityGrant?.permit !== permit) {
      activityGrant?.controller.abort();
      activityGrant = { permit, controller: new AbortController() };
    }

    const { signal } = activityGrant.controller;
    const body = JSON.stringify(activity);
    let cancel!: () => void;
    const withdrawn = new Promise<undefined>((resolve) => {
      cancel = () => resolve(undefined);
      signal.addEventListener('abort', cancel, { once: true });
    });

    try {
      const config = await Promise.race([currentConfiguration(), withdrawn]);

      if (!config || signal.aborted || consent.permit() !== permit) {
        return;
      }

      await transport(`${browser.location.origin}/telemetry/activity`, {
        ...telemetryPost,
        headers: { 'content-type': 'application/json', 'x-browser-telemetry': config.token },
        body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      });
    } catch {
      // Consent withdrawal and transport failures both discard this activity.
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  function activityTimer() {
    const permit = consent.permit();

    if (stopped || !permit || application !== 'web-app') {
      return;
    }

    const started = performance.now();

    return (activity: BrowserActivityTiming | (() => BrowserActivityTiming)) => {
      if (stopped || consent.permit() !== permit) {
        return;
      }

      const durationMs = Math.min(maximumActivityDurationMs, Math.max(0, Math.round(performance.now() - started)));
      const fields = typeof activity === 'function' ? activity() : activity;

      return sendActivity({ ...fields, durationMs }, permit);
    };
  }

  function report(
    code: UnhandledErrorCode,
    error?: unknown,
    source?: { filename: string; lineno: number; colno: number },
  ): Promise<void> | undefined {
    if (stopped) {
      return;
    }

    if (typeof error !== 'object' || error === null) {
      return capture(code, error, source);
    }

    if (!captured.has(error)) {
      captured.set(error, capture(code, error, source));
    }

    return captured.get(error);
  }

  function capture(
    code: UnhandledErrorCode,
    error: unknown,
    source: { filename: string; lineno: number; colno: number } | undefined,
  ): Promise<void> | undefined {
    const permit = consent.permit();
    const sanitized = describeBrowserError(application, browser.location.pathname, code, error);

    if (permit) {
      const location = configuration && browserLocation(error, browser.location.origin, configuration.assets, source);

      return sendCaptured(location ? { ...sanitized, location } : sanitized, permit);
    }

    pending.add(sanitized);

    return undefined;
  }

  function sendCaptured(errorReport: BrowserErrorReport, permit: string): Promise<void> {
    return send(errorReport, () => consent.permit() === permit, true).then(() => undefined);
  }

  function onError(event: ErrorEvent): void {
    void report('unhandled_exception', event.error, event);
  }

  function onRejection(event: PromiseRejectionEvent): void {
    void report('unhandled_rejection', event.reason);
  }

  if (options.globalErrors !== false) {
    browser.addEventListener('error', onError);
    browser.addEventListener('unhandledrejection', onRejection);
  }

  return {
    consent,
    report,
    sendActivity,
    activityTimer,
    performanceReady,
    performanceAllowed,
    pending: pending.items,
    subscribePending: pending.subscribe,
    discard: pending.discard,
    sendCaptured,
    remember: pending.add,
    async sendPending(errorReport: BrowserErrorReport): Promise<boolean> {
      const allowed = () => pending.has(errorReport);

      if (sending || !allowed()) {
        return false;
      }

      sending = true;

      try {
        const accepted = await send(errorReport, allowed, false);

        if (accepted) {
          pending.discard(errorReport);
        }

        return accepted;
      } finally {
        sending = false;
      }
    },
    routeTransition(name: BrowserRouteMetric, duration: number): void {
      if (application === 'web-app' && performanceAllowed()) {
        performanceRuntime?.routeTransition(name, duration);
      }
    },
    stop(): void {
      stopped = true;
      activityGrant?.controller.abort();
      activityGrant = undefined;
      unsubscribe();
      pending.clear();
      performanceRuntime?.stop();

      if (!(options.globalErrors !== false)) {
        return;
      }

      browser.removeEventListener('error', onError);
      browser.removeEventListener('unhandledrejection', onRejection);
    },
  };
}
