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
