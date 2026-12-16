import {
  browserFlowFeature,
  browserFlows,
  browserOutcomes,
  browserUsageFeature,
  includesValue,
  isBrowserUsageEvent,
  isProductFlow,
  isProductPhase,
  maximumActivityDurationMs,
  productFlowFeature,
  productUsageEvents,
  vaultPhases,
} from './activity';
import type { TelemetryFeature } from './features';
import { runtimeActivityFeature, runtimeActivitySchema } from './runtime-activity';

export const traceService = 'web-gateway';
export const realtimeTraceService = 'realtime';
type TraceService = typeof traceService | typeof realtimeTraceService;
export const traceOperations = [
  'http.request',
  'realtime.operation',
  'frontend.flow',
  'frontend.usage',
  'frontend.vault.phase',
  'auth.session.lost',
  'frontend.product.flow',
  'frontend.product.usage',
  'agent.runtime',
] as const;

export const telemetryWindows = ['1h', '6h', '24h', '48h'] as const;
export const telemetryWindowHours = { '1h': 1, '6h': 6, '24h': 24, '48h': 48 } as const;
export type TelemetryWindow = (typeof telemetryWindows)[number];
export type TelemetrySelection = { window: TelemetryWindow; feature?: TelemetryFeature; operation?: string };

const bucketCount = 12;

const httpOutcomes = ['success', 'rejected', 'cancelled', 'error'] as const;
const traceIdPattern = /^(?!0+$)[a-f0-9]{32}$/;
const spanIdPattern = /^(?!0+$)[a-f0-9]{16}$/;
const timestampPattern = /^\d{1,20}$/;

export const telemetryKinds = ['operation', 'flow', 'phase', 'product_flow', 'usage', 'signal', 'agent'] as const;
export type TelemetryKind = (typeof telemetryKinds)[number];
export type TelemetryFailure = {
  key: string;
  feature: TelemetryFeature;
  outcome: 'rejected' | 'error';
  at: number;
};
type TelemetryMetrics = {
  count: number;
  failed: number;
  cancelled: number;
  failureRate: number;
  p50: number | null;
  p95: number | null;
};
export type TelemetryGroup = TelemetryMetrics & {
  key: string;
  kind: TelemetryKind;
  name: string;
  feature: TelemetryFeature;
};
export type TelemetrySeries = {
  feature: TelemetryFeature;
  buckets: { at: number; metrics: TelemetryMetrics | null }[];
};
type TelemetrySection = { groups: TelemetryGroup[]; failures: TelemetryFailure[] };
type TelemetrySummary = {
  backend: TelemetrySection & { series: TelemetrySeries[]; operations: string[] };
  usage: TelemetrySection;
};
export type ObservabilitySnapshot =
  { state: 'disabled' | 'query_error' } | ({ state: 'ready'; limited: boolean } & TelemetrySummary);

type Event = Pick<TelemetryGroup, 'feature' | 'kind' | 'name'> & {
  outcome: (typeof httpOutcomes)[number];
  durationMs?: number;
};
type Counts = Pick<TelemetryMetrics, 'count' | 'failed' | 'cancelled'> & { durations: number[] };
type ChartCoverage = { http?: number; realtime?: number };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function items(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function attribute(attributes: unknown, name: string): string | number | undefined {
  const value = record(record(items(attributes).find((item) => record(item)['key'] === name))['value']);
  const { stringValue, doubleValue, intValue } = value;

  if (typeof stringValue === 'string') {
    return stringValue;
  }

  if (typeof doubleValue === 'number') {
    return doubleValue;
  }

  return typeof intValue === 'string' && /^\d+$/.test(intValue) ? Number(intValue) : undefined;
}

/** Jaeger v3 emits OTLP envelopes. Only the selected resource contributes spans. */
function* serviceSpans(envelopes: readonly unknown[], service: TraceService) {
  for (const envelope of envelopes) {
    for (const item of items(record(record(envelope)['result'])['resourceSpans'])) {
      const resource = record(item);

      if (attribute(record(resource['resource'])['attributes'], 'service.name') !== service) {
        continue;
      }

      yield* items(resource['scopeSpans']).flatMap((scope) => items(record(scope)['spans']).map(record));
    }
  }
}

export function gatewaySpans(envelopes: readonly unknown[]) {
  return serviceSpans(envelopes, traceService);
}

function* dashboardSpans(gateway: readonly unknown[], realtime: readonly unknown[]) {
  yield* gatewaySpans(gateway);

  for (const span of serviceSpans(realtime, realtimeTraceService)) {
    if (span['name'] === 'realtime.operation') {
      yield span;
    }
  }
}

/** A capped search cannot establish coverage before the oldest matching span in the returned window. */
export function limitedSearchStart(
  envelopes: readonly unknown[],
  {
    service,
    operation,
    start,
    end,
    limit,
  }: { service: TraceService; operation: string; start: number; end: number; limit: number },
): number | undefined {
  const traceIds = new Set<string>();
  let oldest = Infinity;

  for (const span of serviceSpans(envelopes, service)) {
    const traceId = span['traceId'];

    if (span['name'] !== operation || !matches(traceId, traceIdPattern)) {
      continue;
    }

    traceIds.add(traceId);
    const identity = spanIdentity(span);

    if (identity && identity.at >= start && identity.at <= end) {
      oldest = Math.min(oldest, identity.at);
    }
  }

  return traceIds.size >= limit ? oldest : undefined;
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function spanIdentity(span: Record<string, unknown>) {
  const { traceId, spanId, startTimeUnixNano: startTime } = span;

  if (matches(traceId, traceIdPattern) && matches(spanId, spanIdPattern) && matches(startTime, timestampPattern)) {
    return { id: `${traceId}/${spanId}`, startTime, at: Number(BigInt(startTime) / BigInt(1000)) };
  }

  return undefined;
}

function emptyCounts(): Counts {
  return { count: 0, failed: 0, cancelled: 0, durations: [] };
}

function tally(counts: Counts, { outcome, durationMs }: Event): void {
  counts.count++;

  if (durationMs !== undefined) {
    counts.durations.push(durationMs);
  }

  if (outcome === 'cancelled') {
    counts.cancelled++;
  } else if (outcome !== 'success') {
    counts.failed++;
  }
}

function metrics({ durations, ...counts }: Counts): TelemetryMetrics {
  durations.sort((a, b) => a - b);

  return {
    ...counts,
    failureRate: counts.count ? counts.failed / counts.count : 0,
    p50: durations[Math.ceil(durations.length * 0.5) - 1] ?? null,
    p95: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
  };
}

function collectSection() {
  const groups = new Map<string, Pick<Event, 'feature' | 'kind' | 'name'> & { counts: Counts }>();
  const failures: TelemetryFailure[] = [];

  return {
    add(event: Event, at: number): void {
      const { feature, kind, name, outcome } = event;
      const key = `${kind} ${name}`;
      const group = groups.get(key) ?? { feature, kind, name, counts: emptyCounts() };

      tally(group.counts, event);
      groups.set(key, group);

      if (outcome === 'error' || outcome === 'rejected') {
        failures.push({ key, feature, outcome, at });
      }
    },
    summary(): TelemetrySection {
      return {
        groups: [...groups.entries()]
          .sort(([a, first], [b, second]) => first.feature.localeCompare(second.feature) || a.localeCompare(b))
          .map(([key, { counts, ...group }]) => ({ key, ...group, ...metrics(counts) })),
        failures: failures.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key)),
      };
    },
  };
}

export function aggregateTraces(
  traces: readonly unknown[],
  featureForOperation: (value: unknown) => TelemetryFeature | undefined,
  {
    start,
    end,
    feature,
    operation,
    realtime = [],
    coverage,
  }: {
    start: number;
    end: number;
    feature?: TelemetryFeature;
    operation?: string;
    realtime?: readonly unknown[];
    coverage?: ChartCoverage;
  },
): TelemetrySummary {
  const backend = collectSection();
  const usage = collectSection();
  const operations = new Set<string>();
  const series = new Map<TelemetryFeature, Counts[]>();
  const seen = new Set<string>();
  const width = Math.max(1, Math.ceil((end - start) / bucketCount));

  for (const span of dashboardSpans(traces, realtime)) {
    const identity = spanIdentity(span);

    if (!identity || identity.at < start || identity.at > end || seen.has(identity.id)) {
      continue;
    }

    const event = classify(span, identity.startTime, featureForOperation);

    if (!event || (feature && event.feature !== feature)) {
      continue;
    }

    seen.add(identity.id);

    if (event.kind !== 'operation') {
      usage.add(event, identity.at);
      continue;
    }

    operations.add(event.name);

    if (!operation || event.name === operation) {
      backend.add(event, identity.at);

      const buckets = series.get(event.feature) ?? Array.from({ length: bucketCount }, emptyCounts);
      const index = Math.min(bucketCount - 1, Math.floor((identity.at - start) / width));

      tally(buckets[index], event);
      series.set(event.feature, buckets);
    }
  }

  return {
    backend: {
      ...backend.summary(),
      operations: [...operations].sort(),
      series: chartSeries(series, start, width, coverage),
    },
    usage: usage.summary(),
  };
}

function chartSeries(
  series: ReadonlyMap<TelemetryFeature, Counts[]>,
  start: number,
  width: number,
  coverage?: ChartCoverage,
): TelemetrySeries[] {
  return [...series.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([feature, buckets]) => {
      const completeFrom = feature === 'realtime' ? coverage?.realtime : coverage?.http;

      return {
        feature,
        buckets: buckets.map((counts, index) => {
          const at = start + index * width;

          return { at, metrics: at < (completeFrom ?? start) ? null : metrics(counts) };
        }),
      };
    });
}

function httpDuration(startTime: string, endTime: unknown): number | undefined {
  if (!matches(endTime, timestampPattern)) {
    return undefined;
  }

  const nanos = BigInt(endTime) - BigInt(startTime);

  return nanos >= 0 ? Number(nanos) / 1_000_000 : undefined;
}

function classify(
  span: Record<string, unknown>,
  startTime: string,
  featureForOperation: (value: unknown) => TelemetryFeature | undefined,
): Event | undefined {
  if (span['name'] === 'http.request' || span['name'] === 'realtime.operation') {
    return classifyBackend(span, startTime, featureForOperation);
  }

  if (span['name'] === 'agent.runtime') {
    const attributes = span['attributes'];
    const report = runtimeActivitySchema.safeParse({
      name: attribute(attributes, 'name'),
      outcome: attribute(attributes, 'outcome'),
      durationMs: attribute(attributes, 'duration_ms'),
    });

    return report.success
      ? { kind: 'agent', feature: runtimeActivityFeature(report.data.name), ...report.data }
      : undefined;
  }

  return classifyBrowser(span);
}

function classifyBackend(
  { name, attributes, endTimeUnixNano: endTime }: Record<string, unknown>,
  startTime: string,
  featureForOperation: (value: unknown) => TelemetryFeature | undefined,
): Event | undefined {
  const outcome = attribute(attributes, 'outcome');
  const operation = attribute(attributes, 'operation');
  const feature = featureForOperation(operation);
  const recordedFeature = attribute(attributes, 'feature');
  const durationMs = httpDuration(startTime, endTime);

  // Derive the feature from the reviewed operation for both new and pre-upgrade traces.
  if (
    typeof operation === 'string' &&
    feature &&
    (recordedFeature === undefined || recordedFeature === feature) &&
    (name === 'realtime.operation') === (feature === 'realtime') &&
    includesValue(httpOutcomes, outcome) &&
    durationMs !== undefined
  ) {
    return { kind: 'operation', feature, name: operation, outcome, durationMs };
  }

  return undefined;
}

function classifyBrowser(span: Record<string, unknown>): Event | undefined {
  const { name, attributes } = span;

  if (name === 'auth.session.lost') {
    return { kind: 'signal', feature: 'auth', name, outcome: 'error' };
  }

  if (name === 'frontend.usage') {
    const event = attribute(attributes, 'event');

    return isBrowserUsageEvent(event)
      ? { kind: 'usage', feature: browserUsageFeature(event), name: event, outcome: 'success' }
      : undefined;
  }

  if (name === 'frontend.product.usage') {
    const flow = attribute(attributes, 'flow') ?? attribute(attributes, 'feature');
    const event = attribute(attributes, 'event');

    return isProductFlow(flow) && includesValue(productUsageEvents, event)
      ? { kind: 'usage', feature: productFlowFeature(flow), name: `${flow}.${event}`, outcome: 'success' }
      : undefined;
  }

  return timedBrowserActivity(name, attributes);
}

function timedBrowserActivity(name: unknown, attributes: unknown): Event | undefined {
  const outcome = attribute(attributes, 'outcome');
  const durationMs = attribute(attributes, 'duration_ms');

  if (
    !includesValue(browserOutcomes, outcome) ||
    typeof durationMs !== 'number' ||
    !Number.isFinite(durationMs) ||
    durationMs < 0 ||
    durationMs > maximumActivityDurationMs
  ) {
    return undefined;
  }

  if (name === 'frontend.flow') {
    const flow = attribute(attributes, 'flow');

    return includesValue(browserFlows, flow)
      ? { kind: 'flow', feature: browserFlowFeature(flow), name: flow, outcome, durationMs }
      : undefined;
  }

  if (name === 'frontend.product.flow') {
    const flow = attribute(attributes, 'flow');
    const phase = attribute(attributes, 'phase');

    return isProductFlow(flow) && isProductPhase(flow, phase)
      ? { kind: 'product_flow', feature: productFlowFeature(flow), name: `${flow}.${phase}`, outcome, durationMs }
      : undefined;
  }

  if (name === 'frontend.vault.phase') {
    const phase = attribute(attributes, 'phase');

    return includesValue(vaultPhases, phase)
      ? { kind: 'phase', feature: 'vault', name: phase, outcome, durationMs }
      : undefined;
  }

  return undefined;
}
