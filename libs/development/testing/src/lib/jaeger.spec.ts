import { describe, expect, it } from 'vitest';

import { syntheticFailureTraceId, syntheticJaegerTrace } from './jaeger';

describe('synthetic Jaeger traces', () => {
  it('uses distinct identities and approved outcomes for the server operation and browser flow', () => {
    const server = syntheticJaegerTrace('http.request', 1_000);
    const browser = syntheticJaegerTrace('frontend.flow', 1_000);
    const [success, rejected] = server.result.resourceSpans[0].scopeSpans[0].spans;
    const [completed, failed] = browser.result.resourceSpans[0].scopeSpans[0].spans;

    expect(new Set([success.traceId, rejected.traceId, completed.traceId, failed.traceId]).size).toBe(4);
    expect(rejected.traceId).toBe(syntheticFailureTraceId);
    expect(rejected.attributes).toContainEqual({ key: 'outcome', value: { stringValue: 'rejected' } });
    expect(failed.attributes).toContainEqual({ key: 'outcome', value: { stringValue: 'error' } });
    expect(failed.attributes).toContainEqual({ key: 'duration_ms', value: { intValue: '121' } });
  });
});
