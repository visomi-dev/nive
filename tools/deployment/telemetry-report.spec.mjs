import assert from 'node:assert/strict';
import { test } from 'node:test';

import { aggregateTraces, fetchWindow, formatReport } from './telemetry-report.mjs';

const traceID = '1'.repeat(32);
const successTraceId = '2'.repeat(32);

function span(id, name, fields = {}, duration = 100_000, startTime = 10) {
  return {
    traceId: fields.outcome === 'success' ? successTraceId : traceID,
    spanId: id.toString(16).padStart(16, '0'),
    name,
    startTimeUnixNano: String(startTime * 1000),
    endTimeUnixNano: String((startTime + duration) * 1000),
    attributes: Object.entries(fields).map(([key, value]) => ({
      key,
      value: typeof value === 'string' ? { stringValue: value } : { intValue: String(value) },
    })),
  };
}

const fixture = {
  result: {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'web-gateway' } }] },
        scopeSpans: [
          {
            spans: [
              span(1, 'http.request', { operation: 'auth.session.read', outcome: 'success' }),
              span(2, 'http.request', { operation: 'auth.session.read', outcome: 'rejected' }, 200_000, 11),
              span(3, 'http.request', { operation: 'auth.session.read', outcome: 'error' }, 300_000, 12),
              span(4, 'frontend.flow', { flow: 'signin_password', outcome: 'cancelled', duration_ms: 350 }),
              span(5, 'frontend.flow', { flow: 'signin_password', outcome: 'success', duration_ms: 900 }),
              span(6, 'frontend.vault.phase', { phase: 'webauthn_result', outcome: 'success', duration_ms: 33 }),
              span(7, 'auth.session.lost'),
              span(8, 'http.request', { operation: 'auth.synthetic-private', outcome: 'error' }),
              span(9, 'frontend.flow', { flow: 'synthetic-private', outcome: 'error', duration_ms: 42 }),
              span(10, 'frontend.flow', { flow: 'recovery', outcome: 'error', duration_ms: 42 }, 400, 9),
              span(11, 'http.request', { operation: 'auth.session.read', outcome: 'cancelled' }),
              span(12, 'http.request', { operation: 'auth.session.read', outcome: 'unknown' }),
              span(13, 'frontend.usage', { event: 'vault_opened', feature: 'vault' }),
            ],
          },
        ],
      },
    ],
  },
};

test('aggregates windowed, unique approved spans and formats only approved fields', () => {
  const result = aggregateTraces([fixture, fixture], { start: 10 });
  const formatted = formatReport(result);

  assert.match(formatted, /operation auth\.session\.read \| 4 \| 0 \| 50\.0% \| 1 \| 100\.0 \| 300\.0/);
  assert.match(formatted, /flow signin_password \| 2 \| 0 \| 0\.0% \| 1 \| 350\.0 \| 900\.0/);
  assert.match(formatted, /phase webauthn_result \| 1 \| 0 \| 0\.0% \| 0 \| 33\.0 \| 33\.0/);
  assert.match(formatted, /usage vault_opened \| 1 \| 0 \| 0\.0% \| 0 \| — \| — \| vault/);
  assert.match(formatted, /signal auth\.session\.lost \| 1 \| 0 \| 100\.0% \| 0 \| — \| —/);
  assert.deepEqual(
    result.failures.map(({ category, at }) => [category, at]),
    [
      ['error', 12],
      ['rejected', 11],
      ['error', 10],
    ],
  );
  assert.doesNotMatch(formatted, /synthetic-private|recovery/);
  assert.deepEqual(
    formatted.split('\n').filter((line) => line.includes(traceID)),
    [
      `operation auth.session.read | error | 1 | 1970-01-01T00:00:00.000Z | ${traceID}`,
      `operation auth.session.read | rejected | 1 | 1970-01-01T00:00:00.000Z | ${traceID}`,
      `signal auth.session.lost | error | 1 | 1970-01-01T00:00:00.000Z | ${traceID}`,
    ],
  );
  assert.ok(!formatted.includes(successTraceId));
});

test('formats an empty window', () => {
  assert.equal(formatReport(aggregateTraces([])), 'No matching telemetry in the selected window.');
});

test('reports Household timings and failures using only reviewed names and outcomes', () => {
  const operation = 'household.member.remove';
  const marker = 'SYNTHETIC_PRIVATE_HOUSEHOLD';
  const traces = structuredClone(fixture);
  const [scope] = traces.result.resourceSpans[0].scopeSpans;

  scope.spans = [
    span(1, 'http.request', { operation, outcome: 'success', 'household.id': marker }, 20_000),
    span(
      2,
      'http.request',
      {
        operation,
        outcome: 'rejected',
        'url.full': `https://example.test/${marker}`,
        'member.role': 'co-admin',
        'exception.message': marker,
      },
      100_000,
    ),
    span(3, 'http.request', { operation: `household.${marker}`, outcome: 'error' }),
  ];
  const result = aggregateTraces([traces]);
  const output = formatReport(result);

  assert.deepEqual(result.failures, [
    {
      key: `operation ${operation}`,
      feature: 'household',
      name: operation,
      category: 'rejected',
      count: 1,
      at: 10,
      traceId: traceID,
    },
  ]);
  assert.match(output, /operation household\.member\.remove \| 2 \| 0 \| 50\.0% \| 0 \| 20\.0 \| 100\.0/);
  assert.match(output, /operation household\.member\.remove \| rejected \| 1 \|/);
  assert.ok(!output.includes(marker));
  assert.ok(!output.includes('co-admin'));
  assert.deepEqual(
    output.split('\n').filter((line) => line.includes(traceID)),
    [`operation ${operation} | rejected | 1 | 1970-01-01T00:00:00.000Z | ${traceID}`],
  );
  assert.ok(!output.includes(successTraceId));
});

test('reports Agent timings and failures with fixed names and durations', () => {
  const traces = structuredClone(fixture);
  const [scope] = traces.result.resourceSpans[0].scopeSpans;
  const marker = 'SYNTHETIC_PRIVATE_RUNTIME';

  scope.spans = [
    span(1, 'agent.runtime', { name: 'accounts list', outcome: 'success', duration_ms: 20, prompt: marker }),
    span(2, 'agent.runtime', { name: 'accounts list', outcome: 'rejected', duration_ms: 40, deviceId: marker }),
    span(3, 'agent.runtime', { name: marker, outcome: 'error', duration_ms: 70 }),
    span(4, 'agent.runtime', { name: 'nive_summary', outcome: 'cancelled', duration_ms: 8 }),
  ];
  const output = formatReport(aggregateTraces([traces]));

  assert.match(output, /^Agent \| Count/);
  assert.match(output, /agent accounts list \| 2 \| 0 \| 50\.0% \| 0 \| 20\.0 \| 40\.0/);
  assert.match(output, /agent nive_summary \| 1 \| 0 \| 0\.0% \| 1 \| 8\.0 \| 8\.0/);
  assert.match(output, /^agent accounts list \| rejected \| 1 \|/m);
  assert.ok(!output.includes(marker));
  assert.deepEqual(
    output.split('\n').filter((line) => line.includes(traceID)),
    [`agent accounts list | rejected | 1 | 1970-01-01T00:00:00.000Z | ${traceID}`],
  );
  assert.ok(!output.includes(successTraceId));
});

test('subdivides full searches using matching in-window spans from the selected service', async (context) => {
  const operation = 'realtime.operation';
  const service = 'realtime';
  const selected = structuredClone(fixture);
  const [resource] = selected.result.resourceSpans;

  resource.resource.attributes[0].value.stringValue = service;
  const [scope] = resource.scopeSpans;
  const fields = { operation: 'realtime.session.check', outcome: 'error', 'error.category': 'unavailable' };
  const records = Array.from({ length: 100 }, (_, index) => ({
    ...span(index + 1, operation, fields, 20_000, (index < 50 ? 500 : 1_500) * 1_000),
    traceId: (index + 1).toString(16).padStart(32, '0'),
  }));
  const windows = [];

  context.mock.method(globalThis, 'fetch', async (url) => {
    const start = Date.parse(url.searchParams.get('query.startTimeMin'));
    const end = Date.parse(url.searchParams.get('query.startTimeMax'));

    windows.push([start, end]);
    assert.equal(url.searchParams.get('query.serviceName'), service);
    assert.equal(url.searchParams.get('query.operationName'), operation);
    scope.spans = records.filter((record) => {
      const time = Number(record.startTimeUnixNano) / 1_000_000;

      return start <= time && time <= end;
    });

    return Response.json(selected);
  });

  const realtime = await fetchWindow('http://127.0.0.1/api/v3/traces', {}, { operation, service }, 0, 2_000);
  const output = formatReport(aggregateTraces([], { start: 0, end: 2_000_000, realtime }));

  assert.deepEqual(windows, [
    [0, 2_000],
    [0, 1_000],
    [1_000, 2_000],
  ]);
  assert.ok(
    output
      .split('\n')
      .includes(
        `operation realtime.session.check | unavailable | 100 | 1970-01-01T00:00:01.500Z | ${records[50].traceId}`,
      ),
  );
});
