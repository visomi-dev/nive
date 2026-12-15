import { describe, expect, it } from 'vitest';

import { aggregateTraces, isHouseholdOperationKey } from './jaeger-traces';

const traceId = 'a'.repeat(32);
const privateMarker = 'SYNTHETIC_PRIVATE_ATTRIBUTE';

it('recognizes Household keys only for server operations', () => {
  expect(isHouseholdOperationKey('operation household.invite.create')).toBe(true);
  expect(isHouseholdOperationKey('operation observability.example')).toBe(false);
  expect(isHouseholdOperationKey('flow household.invite.create')).toBe(false);
});
const operation = 'observability.example';
const allowed = (value: unknown): value is typeof operation => value === operation;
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

    expect(aggregateTraces([fixture, fixture], allowed)).toEqual({
      groups: [
        {
          key: 'operation observability.example',
          kind: 'operation',
          name: operation,
          count: 20,
          failed: 2,
          cancelled: 1,
          failureRate: 0.1,
          p50: 10,
          p95: 19,
        },
      ],
      failures: [
        { key: 'operation observability.example', outcome: 'error', at: 20_000 },
        { key: 'operation observability.example', outcome: 'rejected', at: 19_000 },
      ],
    });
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
      allowed,
      { start: 1_000, end: 6_000 },
    );

    expect(result.groups).toMatchObject([
      { key: 'flow telemetry_example', count: 1, failureRate: 0, p50: 321, p95: 321 },
      { key: 'phase webauthn_result', count: 1, cancelled: 1, failureRate: 0, p50: 12, p95: 12 },
      { key: 'signal auth.session.lost', count: 1, failureRate: 1, p50: null, p95: null },
    ]);
    expect(result.failures).toEqual([{ key: 'signal auth.session.lost', outcome: 'error', at: 5_000 }]);
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain(privateMarker);
    expect(serialized).not.toContain(traceId);
  });
});
