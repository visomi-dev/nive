import assert from 'node:assert/strict';
import { test } from 'node:test';

import { aggregateTraces, formatReport } from './telemetry-report.mjs';

const traceID = '1'.repeat(32);

function span(id, name, fields = {}, duration = 100_000, startTime = 10) {
  return {
    traceId: traceID,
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

  assert.match(formatted, /operation auth.session.read \| 4 \| 50.0% \| 1 \| 100.0 \| 300.0/);
  assert.match(formatted, /flow signin_password \| 2 \| 0.0% \| 1 \| 350.0 \| 900.0/);
  assert.match(formatted, /phase webauthn_result \| 1 \| 0.0% \| 0 \| 33.0 \| 33.0/);
  assert.match(formatted, /usage vault_opened \| 1 \| 0.0% \| 0 \| — \| — \| vault/);
  assert.match(formatted, /signal auth.session.lost \| 1 \| 100.0% \| 0 \| — \| —/);
  assert.deepEqual(
    result.failures.map(({ outcome, at }) => [outcome, at]),
    [
      ['error', 12],
      ['rejected', 11],
      ['error', 10],
    ],
  );
  assert.doesNotMatch(formatted, /synthetic-private|recovery/);
  assert.ok(!formatted.includes(traceID));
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
    { key: `operation ${operation}`, feature: 'household', outcome: 'rejected', at: 10 },
  ]);
  assert.match(output, /operation household\.member\.remove \| 2 \| 50\.0% \| 0 \| 20\.0 \| 100\.0/);
  assert.match(output, /operation household\.member\.remove \| rejected \|/);
  assert.ok(!output.includes(marker));
  assert.ok(!output.includes('co-admin'));
  assert.ok(!output.includes(traceID));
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
  assert.match(output, /agent accounts list \| 2 \| 50.0% \| 0 \| 20.0 \| 40.0/);
  assert.match(output, /agent nive_summary \| 1 \| 0.0% \| 1 \| 8.0 \| 8.0/);
  assert.match(output, /Agent failures.*\nagent accounts list \| rejected \|/);
  assert.ok(!output.includes(marker));
  assert.ok(!output.includes(traceID));
});
