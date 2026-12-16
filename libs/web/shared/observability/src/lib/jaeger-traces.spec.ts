import { describe, expect, it } from 'vitest';

import { aggregateTraces, limitedSearchStart } from './jaeger-traces';

const traceId = 'a'.repeat(32);
const privateMarker = 'SYNTHETIC_PRIVATE_ATTRIBUTE';

const operation = 'observability.example';
const featureForOperation = (value: unknown) => {
  if (value === operation || value === 'observability.snapshot') {
    return 'observability';
  }

  return value === 'household.invite.create' ? 'household' : undefined;
};
const attribute = (key: string, value: string | number) => ({
  key,
  value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value },
});
const span = (id: number, name: string, milliseconds: number, attributes: ReturnType<typeof attribute>[]) => ({
  name,
  traceId,
  spanId: id.toString(16).padStart(16, '0'),
  startTimeUnixNano: String(id * 1_000_000),
  endTimeUnixNano: String((id + milliseconds) * 1_000_000),
  attributes: [...attributes, attribute('url.full', privateMarker)],
});
const envelope = (spans: unknown[], service = 'web-gateway') => ({
  result: {
    resourceSpans: [{ resource: { attributes: [attribute('service.name', service)] }, scopeSpans: [{ spans }] }],
  },
});

describe('Jaeger v3 trace aggregation', () => {
  it('uses nearest rank, excludes cancellations from failed counts, and deduplicates spans', () => {
    const durations = Array.from({ length: 20 }, (_, index) => index + 1);
    const outcomes = new Map([
      [20, 'error'],
      [19, 'rejected'],
      [18, 'cancelled'],
    ]);
    const fixture = envelope(
      durations.map((duration) =>
        span(duration, 'http.request', duration, [
          attribute('operation', operation),
          attribute('outcome', outcomes.get(duration) ?? 'success'),
        ]),
      ),
    );

    const result = aggregateTraces([fixture, fixture], featureForOperation, { start: 1_000, end: 25_000 });

    expect(result.backend).toMatchObject({
      groups: [
        {
          key: 'operation observability.example',
          kind: 'operation',
          name: operation,
          feature: 'observability',
          count: 20,
          failed: 2,
          cancelled: 1,
          failureRate: 0.1,
          p50: 10,
          p95: 19,
        },
      ],
      failures: [
        { key: 'operation observability.example', feature: 'observability', outcome: 'error', at: 20_000 },
        { key: 'operation observability.example', feature: 'observability', outcome: 'rejected', at: 19_000 },
      ],
    });
    const [series] = result.backend.series;

    expect(series.buckets).toHaveLength(12);
    expect(series.buckets[0]).toMatchObject({ at: 1_000, metrics: { count: 2, p50: 1, p95: 2, failureRate: 0 } });
    expect(series.buckets.at(-1)).toMatchObject({ metrics: { count: 0, p50: null, p95: null } });
  });

  it('marks older and incomplete buckets without masking later zero counts', () => {
    const attributes = [attribute('operation', operation), attribute('outcome', 'success')];
    const traces = [
      envelope([span(1, 'http.request', 1, attributes)], 'web-api'),
      envelope([
        span(9, 'http.request', 1, attributes),
        span(4, 'http.request', 1, attributes),
        span(2, 'frontend.flow', 1, []),
      ]),
    ];
    const window = { start: 1_000, end: 25_000 };
    const httpCompleteFrom = limitedSearchStart(traces, {
      service: 'web-gateway',
      operation: 'http.request',
      ...window,
      limit: 1,
    });
    const result = aggregateTraces(traces, featureForOperation, { ...window, coverage: { http: httpCompleteFrom } });
    const [series] = result.backend.series;

    expect(httpCompleteFrom).toBe(4_000);
    expect(series.buckets.slice(0, 2)).toEqual([
      { at: 1_000, metrics: null },
      { at: 3_000, metrics: null },
    ]);
    expect(series.buckets[2]).toMatchObject({ at: 5_000, metrics: { count: 0 } });
    expect(series.buckets[4]).toMatchObject({ at: 9_000, metrics: { count: 1 } });
    expect(result.backend.groups).toMatchObject([{ name: operation, count: 2 }]);
  });

  it('filters features and operations, keeping the operation choices and consented activity independently', () => {
    const http = (id: number, operationName: string, feature?: string) =>
      span(id, 'http.request', 5, [
        attribute('operation', operationName),
        attribute('outcome', 'success'),
        ...(feature ? [attribute('feature', feature)] : []),
      ]);
    const result = aggregateTraces(
      [
        envelope([
          http(1, operation),
          http(2, 'observability.snapshot', 'observability'),
          http(3, 'household.invite.create'),
          http(4, operation, privateMarker),
          span(5, 'frontend.usage', 0, [attribute('event', 'observability_opened')]),
        ]),
      ],
      featureForOperation,
      { start: 1_000, end: 6_000, feature: 'observability', operation },
    );

    expect(result.backend.operations).toEqual([operation, 'observability.snapshot']);
    expect(result.backend.groups).toMatchObject([{ name: operation, count: 1 }]);
    expect(result.usage.groups).toMatchObject([{ name: 'observability_opened', count: 1 }]);
  });

  it('uses the reported browser duration, and drops private or malformed names, IDs and times', () => {
    const flow = span(2, 'frontend.flow', 1, [
      attribute('flow', 'telemetry_example'),
      attribute('outcome', 'success'),
      attribute('duration_ms', 321),
    ]);
    const result = aggregateTraces(
      [
        envelope([flow], 'web-api'),
        envelope([
          flow,
          null,
          { ...flow, traceId: '0'.repeat(32) },
          { ...flow, traceId: privateMarker },
          { ...flow, spanId: privateMarker },
          { ...flow, startTimeUnixNano: privateMarker },
          { ...flow, startTimeUnixNano: '1' },
          span(3, 'http.request', 1, [attribute('operation', privateMarker), attribute('outcome', 'error')]),
          span(4, 'frontend.flow', 1, [
            attribute('flow', privateMarker),
            attribute('outcome', 'error'),
            attribute('duration_ms', 5),
          ]),
          span(5, 'auth.session.lost', 1, []),
          span(6, 'frontend.vault.phase', 1, [
            attribute('phase', 'webauthn_result'),
            attribute('outcome', 'cancelled'),
            attribute('duration_ms', 12),
          ]),
          span(7, 'auth.session.lost', 1, []),
        ]),
      ],
      featureForOperation,
      { start: 1_000, end: 6_000 },
    );

    expect(result.usage.groups).toMatchObject([
      { key: 'signal auth.session.lost', feature: 'auth', count: 1, failureRate: 1, p50: null, p95: null },
      { key: 'flow telemetry_example', feature: 'observability', count: 1, failureRate: 0, p50: 321, p95: 321 },
      { key: 'phase webauthn_result', feature: 'vault', count: 1, cancelled: 1, failureRate: 0, p50: 12, p95: 12 },
    ]);
    expect(result.usage.failures).toEqual([
      { key: 'signal auth.session.lost', feature: 'auth', outcome: 'error', at: 5_000 },
    ]);
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain(privateMarker);
    expect(serialized).not.toContain(traceId);
  });
});
