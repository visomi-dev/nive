import { describe, expect, it } from 'vitest';

import { syntheticFailureTraceId, syntheticJaegerTrace } from './jaeger';

describe('synthetic Jaeger traces', () => {
  it('uses distinct identities and approved outcomes for the server operation and browser flow', () => {
    const server = syntheticJaegerTrace('http.request', 1_000);
    const browser = syntheticJaegerTrace('frontend.flow', 1_000);
    const [success, rejected] = server.result.resourceSpans[0].scopeSpans[0].spans;
    const [completed, failed] = browser.result.resourceSpans[0].scopeSpans[0].spans;
    const household = syntheticJaegerTrace('http.request', 1_000, 'household.invite.create');

    expect(new Set([success.traceId, rejected.traceId, completed.traceId, failed.traceId]).size).toBe(4);
    expect(rejected.traceId).toBe(syntheticFailureTraceId);
    expect(rejected.attributes).toContainEqual({ key: 'outcome', value: { stringValue: 'rejected' } });
    expect(failed.attributes).toContainEqual({ key: 'outcome', value: { stringValue: 'error' } });
    expect(failed.attributes).toContainEqual({ key: 'duration_ms', value: { intValue: '121' } });
    expect(household.result.resourceSpans[0].scopeSpans[0].spans[0].attributes).toContainEqual({
      key: 'operation',
      value: { stringValue: 'household.invite.create' },
    });
  });
});

it('provides distinct, allowlisted product activity fixtures', () => {
  const flow = syntheticJaegerTrace('frontend.product.flow');
  const usage = syntheticJaegerTrace('frontend.product.usage');
  const fallback = syntheticJaegerTrace('frontend.vault.phase');
  const agent = syntheticJaegerTrace('agent.runtime');
  const [completed, failed] = flow.result.resourceSpans[0].scopeSpans[0].spans;
  const [opened, finished] = usage.result.resourceSpans[0].scopeSpans[0].spans;

  expect(new Set([completed.traceId, failed.traceId, opened.traceId, finished.traceId]).size).toBe(4);
  expect(completed.attributes).toContainEqual({ key: 'phase', value: { stringValue: 'goal' } });
  expect(opened.attributes).toContainEqual({ key: 'event', value: { stringValue: 'opened' } });
  expect(finished.attributes).toContainEqual({ key: 'event', value: { stringValue: 'finished' } });
  expect(agent.result.resourceSpans[0].scopeSpans[0].spans[0].attributes).toContainEqual({
    key: 'name',
    value: { stringValue: 'accounts list' },
  });
  expect(fallback.result.resourceSpans[0].scopeSpans[0].spans[0].attributes).toContainEqual({
    key: 'flow',
    value: { stringValue: 'telemetry_example' },
  });
});
