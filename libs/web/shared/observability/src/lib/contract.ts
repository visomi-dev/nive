export const applications = ['web-site', 'web-app'] as const;
export const browserErrorCodes = [
  'unhandled_exception',
  'unhandled_rejection',
  'request_failed',
  'startup_failed',
] as const;
export const browserErrorKinds = [
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'unknown',
] as const;
export const screens = ['home', 'ui', 'dashboard', 'unknown'] as const;
export const browserRouteMetrics = ['route_completed', 'route_cancelled', 'route_failed'] as const;
export type BrowserRouteMetric = (typeof browserRouteMetrics)[number];
export const maximumBrowserLocationCoordinate = 1_000_000;
// Keep these values in sync with the literals in performance.ts, which keep the site within its JS budget.
export const browserPerformanceLimits = { durationMs: 300_000, cls: 10 } as const;
export const browserPerformanceMetrics = [
  'cls',
  'fcp',
  'inp',
  'lcp',
  'ttfb',
  'dom_interactive',
  'dom_content_loaded',
  'load',
  ...browserRouteMetrics,
] as const;

export type BrowserPerformanceMetric = (typeof browserPerformanceMetrics)[number];
export type BrowserPerformanceMeasurement = { name: BrowserPerformanceMetric; value: number };
export type BrowserPerformanceReport = {
  application: BrowserApplication;
  screen: BrowserScreen;
  measurements: BrowserPerformanceMeasurement[];
};

export type BrowserApplication = (typeof applications)[number];
export type BrowserErrorCode = (typeof browserErrorCodes)[number];
export type BrowserErrorKind = (typeof browserErrorKinds)[number];
export type BrowserScreen = (typeof screens)[number];
export type BrowserLocation = { asset: string; line: number; column: number };
export type BrowserErrorReport = {
  application: BrowserApplication;
  code: BrowserErrorCode;
  kind: BrowserErrorKind;
  screen: BrowserScreen;
  location?: BrowserLocation;
  correlation?: string;
};
export type BrowserTelemetryConfig = {
  token: string;
  assets: { path: string; id: string }[];
};
