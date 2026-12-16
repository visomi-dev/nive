import {
  browserFlows,
  browserOutcomes,
  includesValue,
  isBrowserUsageEvent,
  isProductFlow,
  isProductPhase,
  maximumActivityDurationMs,
  productUsageEvents,
  vaultPhases,
} from './activity';
import { runtimeActivitySchema } from './runtime-activity';

export const traceService = 'web-gateway';
export const traceOperations = [
  'http.request',
  'frontend.flow',
  'frontend.usage',
  'frontend.vault.phase',
  'frontend.product.flow',
  'frontend.product.usage',
  'auth.session.lost',
  'agent.runtime',
] as const;

export function isHouseholdOperationKey(key: string): boolean {
  return key.startsWith('operation household.');
}

export function isAgentActivityKey(key: string): boolean {
  return key.startsWith('agent ');
}

const httpOutcomes = ['success', 'rejected', 'cancelled', 'error'] as const;
const traceIdPattern = /^(?!0+$)[a-f0-9]{32}$/;
const spanIdPattern = /^(?!0+$)[a-f0-9]{16}$/;
const timestampPattern = /^\d{1,20}$/;

export const telemetryKinds = ['operation', 'flow', 'phase', 'product_flow', 'usage', 'signal', 'agent'] as const;
export type TelemetryKind = (typeof telemetryKinds)[number];
export type TelemetryFailure = {
  key: string;
  outcome: 'rejected' | 'error';
  at: number;
};
type TelemetryGroup = {
  key: string;
  kind: TelemetryKind;
  name: string;
  count: number;
  failed: number;
  cancelled: number;
  failureRate: number;
  p50: number | null;
  p95: number | null;
};
export type TelemetrySummary = { groups: TelemetryGroup[]; failures: TelemetryFailure[] };
export type ObservabilitySnapshot =
  { state: 'disabled' | 'query_error' } | ({ state: 'ready'; limited: boolean } & TelemetrySummary);

type Event = {
  kind: TelemetryKind;
  name: string;
  outcome: (typeof httpOutcomes)[number];
  durationMs?: number;
};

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
export function* gatewaySpans(envelopes: readonly unknown[]) {
  for (const envelope of envelopes) {
    for (const item of items(record(record(envelope)['result'])['resourceSpans'])) {
      const resource = record(item);

      if (attribute(record(resource['resource'])['attributes'], 'service.name') !== traceService) {
        continue;
      }

      yield* items(resource['scopeSpans']).flatMap((scope) => items(record(scope)['spans']).map(record));
    }
  }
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

export function aggregateTraces(
  traces: readonly unknown[],
  isHttpOperation: (value: unknown) => value is string,
  { start = 0, end = Infinity }: { start?: number; end?: number } = {},
): TelemetrySummary {
  const groups = new Map<
    string,
    Pick<TelemetryGroup, 'kind' | 'name' | 'count' | 'failed' | 'cancelled'> & {
      durations: number[];
    }
  >();
  const failures: TelemetryFailure[] = [];
  const seen = new Set<string>();

  for (const span of gatewaySpans(traces)) {
    const identity = spanIdentity(span);

    if (!identity) {
      continue;
    }

    const { at, id, startTime } = identity;

    if (at < start || at > end || seen.has(id)) {
      continue;
    }

    const event = classify(span, startTime, isHttpOperation);

    if (!event) {
      continue;
    }

    seen.add(id);
    const { kind, name, outcome, durationMs } = event;
    const key = `${kind} ${name}`;
    const group = groups.get(key) ?? { kind, name, count: 0, failed: 0, cancelled: 0, durations: [] };

    group.count++;

    if (durationMs !== undefined) {
      group.durations.push(durationMs);
    }

    if (outcome === 'cancelled') {
      group.cancelled++;
    } else if (outcome !== 'success') {
      group.failed++;
      failures.push({ key, outcome, at });
    }

    groups.set(key, group);
  }

  return {
    groups: [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, { durations, ...group }]) => {
        durations.sort((a, b) => a - b);

        return {
          key,
          ...group,
          failureRate: group.failed / group.count,
          p50: durations[Math.ceil(durations.length * 0.5) - 1] ?? null,
          p95: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
        };
      }),
    failures: failures.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key)),
  };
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
  isHttpOperation: (value: unknown) => value is string,
): Event | undefined {
  const { name, attributes, endTimeUnixNano: endTime } = span;

  if (name === 'auth.session.lost') {
    return { kind: 'signal', name, outcome: 'error' };
  }

  if (name === 'frontend.usage') {
    const event = attribute(attributes, 'event');

    return isBrowserUsageEvent(event) ? { kind: 'usage', name: event, outcome: 'success' } : undefined;
  }

  if (name === 'frontend.product.usage') {
    const feature = attribute(attributes, 'flow') ?? attribute(attributes, 'feature');
    const event = attribute(attributes, 'event');

    return isProductFlow(feature) && includesValue(productUsageEvents, event)
      ? { kind: 'usage', name: `${feature}.${event}`, outcome: 'success' }
      : undefined;
  }

  const outcome = attribute(attributes, 'outcome');

  if (name === 'agent.runtime') {
    const report = runtimeActivitySchema.safeParse({
      name: attribute(attributes, 'name'),
      outcome,
      durationMs: attribute(attributes, 'duration_ms'),
    });

    return report.success ? { kind: 'agent', ...report.data } : undefined;
  }

  if (name === 'http.request') {
    const operation = attribute(attributes, 'operation');
    const durationMs = httpDuration(startTime, endTime);

    return isHttpOperation(operation) && includesValue(httpOutcomes, outcome) && durationMs !== undefined
      ? { kind: 'operation', name: operation, outcome, durationMs }
      : undefined;
  }

  return timedBrowserActivity(name, attributes, outcome);
}

function timedBrowserActivity(name: unknown, attributes: unknown, outcome: unknown): Event | undefined {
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

    return includesValue(browserFlows, flow) ? { kind: 'flow', name: flow, outcome, durationMs } : undefined;
  }

  if (name === 'frontend.product.flow') {
    const flow = attribute(attributes, 'flow');
    const phase = attribute(attributes, 'phase');

    return isProductFlow(flow) && isProductPhase(flow, phase)
      ? { kind: 'product_flow', name: `${flow}.${phase}`, outcome, durationMs }
      : undefined;
  }

  if (name === 'frontend.vault.phase') {
    const phase = attribute(attributes, 'phase');

    return includesValue(vaultPhases, phase) ? { kind: 'phase', name: phase, outcome, durationMs } : undefined;
  }

  return undefined;
}
