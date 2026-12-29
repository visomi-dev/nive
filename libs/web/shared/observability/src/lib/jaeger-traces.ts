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

export const telemetryBucketCount = 12;

const httpOutcomes = ['success', 'rejected', 'cancelled', 'error'] as const;

export const telemetryFailureCategories = [
  'unavailable',
  'internal',
  'invalid_request',
  'unauthenticated',
  'forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'rejected',
  'error',
] as const;
export const traceIdPattern = /^(?!0+$)[a-f0-9]{32}$/;
const spanIdPattern = /^(?!0+$)[a-f0-9]{16}$/;
const timestampPattern = /^\d{1,20}$/;

export const telemetryKinds = ['operation', 'flow', 'phase', 'product_flow', 'usage', 'signal', 'agent'] as const;
export type TelemetryKind = (typeof telemetryKinds)[number];
export type TelemetryFailure = {
  key: string;
  feature: TelemetryFeature;
  name: string;
  category: (typeof telemetryFailureCategories)[number];
  count: number;
  at: number;
  traceId: string;
};
type TelemetryMetrics = {
  count: number;
  failed: number;
  cancelled: number;
  notFound: number;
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
export type TelemetryCoverage = 'complete' | 'partial' | 'unavailable';
export type TelemetryBucket = { at: number } & (
  { coverage: 'complete' | 'partial'; metrics: TelemetryMetrics } | { coverage: 'unavailable'; metrics: null }
);
export type TelemetrySeries = { feature: TelemetryFeature; buckets: TelemetryBucket[] };
type TelemetrySection = { groups: TelemetryGroup[]; failures: TelemetryFailure[] };
type TelemetrySummary = {
  backend: TelemetrySection & { series: TelemetrySeries[]; operations: string[] };
  usage: TelemetrySection;
};
export type ObservabilitySnapshot =
  { state: 'disabled' | 'query_error' } | ({ state: 'ready'; incomplete: boolean } & TelemetrySummary);

type OperationCatalog = {
  featureForOperation: (value: unknown) => TelemetryFeature | undefined;
  isPublicPageOperation: (operation: string) => boolean;
};

type Event = Pick<TelemetryGroup, 'feature' | 'kind' | 'name'> & {
  outcome: (typeof httpOutcomes)[number];
  category?: TelemetryFailure['category'];
  notFound?: boolean;
  durationMs?: number;
};
type Counts = Pick<TelemetryMetrics, 'count' | 'failed' | 'cancelled' | 'notFound'> & { durations: number[] };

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

function* dashboardSpans(gateway: readonly unknown[], realtime: readonly unknown[]) {
  yield* serviceSpans(gateway, traceService);

  for (const span of serviceSpans(realtime, realtimeTraceService)) {
    if (span['name'] === 'realtime.operation') {
      yield span;
    }
  }
}

/** Search depth counts traces even when a trace contains multiple matching spans. */
export function reachedTraceLimit(
  envelopes: readonly unknown[],
  {
    service,
    operation,
    start,
    end,
    limit,
  }: { service: TraceService; operation: string; start: number; end: number; limit: number },
): boolean {
  const traceIds = new Set<string>();

  for (const span of serviceSpans(envelopes, service)) {
    if (span['name'] !== operation) {
      continue;
    }

    const identity = spanIdentity(span);

    if (identity && identity.at >= start && identity.at <= end) {
      traceIds.add(identity.traceId);

      if (traceIds.size >= limit) {
        return true;
      }
    }
  }

  return false;
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function spanIdentity(span: Record<string, unknown>) {
  const { traceId, spanId, startTimeUnixNano: startTime } = span;

  if (matches(traceId, traceIdPattern) && matches(spanId, spanIdPattern) && matches(startTime, timestampPattern)) {
    return { id: `${traceId}/${spanId}`, traceId, startTime, at: Number(BigInt(startTime) / BigInt(1000)) };
  }

  return undefined;
}

function emptyCounts(): Counts {
  return { count: 0, failed: 0, cancelled: 0, notFound: 0, durations: [] };
}

function failureCategory({ outcome, category, notFound }: Event): TelemetryFailure['category'] | undefined {
  if (!notFound && (outcome === 'rejected' || outcome === 'error')) {
    return category ?? outcome;
  }

  return undefined;
}

function tally(counts: Counts, event: Event): void {
  const { outcome, durationMs, notFound } = event;

  counts.count++;

  if (durationMs !== undefined) {
    counts.durations.push(durationMs);
  }

  if (notFound) {
    counts.notFound++;
  } else if (outcome === 'cancelled') {
    counts.cancelled++;
  } else if (failureCategory(event)) {
    counts.failed++;
  }
}

function metrics({ durations, ...counts }: Counts): TelemetryMetrics {
  durations.sort((a, b) => a - b);
  const rateCount = counts.count - counts.notFound;

  return {
    ...counts,
    failureRate: rateCount ? counts.failed / rateCount : 0,
    p50: durations[Math.ceil(durations.length * 0.5) - 1] ?? null,
    p95: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
  };
}

function collectSection() {
  const groups = new Map<string, Pick<Event, 'feature' | 'kind' | 'name'> & { counts: Counts }>();
  const failures = new Map<string, TelemetryFailure>();

  return {
    add(event: Event, { at, traceId }: Pick<TelemetryFailure, 'at' | 'traceId'>): void {
      const { feature, kind, name } = event;
      const key = `${kind} ${name}`;
      const group = groups.get(key) ?? { feature, kind, name, counts: emptyCounts() };

      tally(group.counts, event);
      groups.set(key, group);

      const category = failureCategory(event);

      if (!category) {
        return;
      }

      const failureKey = `${key} ${category}`;
      const previous = failures.get(failureKey);
      const latest = !previous || at > previous.at || (at === previous.at && traceId < previous.traceId);

      failures.set(failureKey, {
        key,
        feature,
        name,
        category,
        count: (previous?.count ?? 0) + 1,
        at: latest ? at : previous.at,
        traceId: latest ? traceId : previous.traceId,
      });
    },
    summary(): TelemetrySection {
      return {
        groups: [...groups.entries()]
          .sort(([a, first], [b, second]) => first.feature.localeCompare(second.feature) || a.localeCompare(b))
          .map(([key, { counts, ...group }]) => ({ key, ...group, ...metrics(counts) })),
        failures: [...failures.values()].sort(
          (a, b) => b.at - a.at || a.key.localeCompare(b.key) || a.category.localeCompare(b.category),
        ),
      };
    },
  };
}

export function aggregateTraces(
  traces: readonly unknown[],
  catalog: OperationCatalog,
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
    coverage?: { http: readonly TelemetryCoverage[]; realtime: readonly TelemetryCoverage[] };
  },
): TelemetrySummary {
  const backend = collectBackend(start, end, coverage, operation);
  const usage = collectSection();
  const seen = new Set<string>();

  for (const span of dashboardSpans(traces, realtime)) {
    const identity = spanIdentity(span);

    if (!identity || identity.at < start || identity.at > end || seen.has(identity.id)) {
      continue;
    }

    const event = classify(span, identity.startTime, catalog);

    if (!event || (feature && event.feature !== feature)) {
      continue;
    }

    seen.add(identity.id);

    if (event.kind === 'operation') {
      backend.add(event, identity);
    } else {
      usage.add(event, identity);
    }
  }

  return { backend: backend.summary(), usage: usage.summary() };
}

function collectBackend(
  start: number,
  end: number,
  coverage: { http: readonly TelemetryCoverage[]; realtime: readonly TelemetryCoverage[] } | undefined,
  operation?: string,
) {
  const section = collectSection();
  const operations = new Set<string>();
  const series = new Map<TelemetryFeature, Counts[]>();
  const width = Math.max(1, Math.ceil((end - start) / telemetryBucketCount));

  return {
    add(event: Event, identity: Pick<TelemetryFailure, 'at' | 'traceId'>): void {
      operations.add(event.name);

      if (operation && operation !== event.name) {
        return;
      }

      const buckets = series.get(event.feature) ?? Array.from({ length: telemetryBucketCount }, emptyCounts);

      series.set(event.feature, buckets);

      section.add(event, identity);
      const index = Math.min(telemetryBucketCount - 1, Math.floor((identity.at - start) / width));

      tally(buckets[index], event);
    },
    summary(): TelemetrySummary['backend'] {
      return {
        ...section.summary(),
        operations: [...operations].sort(),
        series: chartSeries(series, start, width, coverage),
      };
    },
  };
}

function chartSeries(
  series: ReadonlyMap<TelemetryFeature, Counts[]>,
  start: number,
  width: number,
  coverage?: { http: readonly TelemetryCoverage[]; realtime: readonly TelemetryCoverage[] },
): TelemetrySeries[] {
  return [...series.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([feature, buckets]) => ({
      feature,
      buckets: buckets.map((counts, index): TelemetryBucket => {
        const at = start + index * width;
        const status = coverage?.[feature === 'realtime' ? 'realtime' : 'http'][index] ?? 'complete';

        if (status === 'unavailable' && !counts.count) {
          return { at, coverage: 'unavailable', metrics: null };
        }

        // Whole traces can include an in-range span from an adjacent failed search.
        return { at, coverage: status === 'complete' ? 'complete' : 'partial', metrics: metrics(counts) };
      }),
    }));
}

function httpDuration(startTime: string, endTime: unknown): number | undefined {
  if (!matches(endTime, timestampPattern)) {
    return undefined;
  }

  const nanos = BigInt(endTime) - BigInt(startTime);

  return nanos >= 0 ? Number(nanos) / 1_000_000 : undefined;
}

function classify(span: Record<string, unknown>, startTime: string, catalog: OperationCatalog): Event | undefined {
  if (span['name'] === 'http.request' || span['name'] === 'realtime.operation') {
    return classifyBackend(span, startTime, catalog);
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
  { featureForOperation, isPublicPageOperation }: OperationCatalog,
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
    const recordedCategory = attribute(attributes, 'error.category');
    const category = includesValue(telemetryFailureCategories, recordedCategory) ? recordedCategory : undefined;

    return {
      kind: 'operation',
      feature,
      name: operation,
      outcome,
      durationMs,
      category,
      notFound: outcome === 'rejected' && category === 'not_found' && isPublicPageOperation(operation),
    };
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
