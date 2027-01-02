import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { SpanStatusCode } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, TracerProvider } from '@opentelemetry/sdk-trace';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { httpObservability, markHttpOperation } from '../middleware/http';

import { currentObservability, initializeObservability } from './observability';
import type { Observability, ObservabilityOptions } from './observability';

const marker = 'SYNTHETIC_CUSTOMER_SECRET_8d51';
let telemetry: Observability | undefined;

function fixture(overrides: Partial<ObservabilityOptions> = {}) {
  const lines: Record<string, unknown>[] = [];
  const spans = new InMemorySpanExporter();
  const metrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter: metrics, exportIntervalMillis: 60_000 });

  telemetry = initializeObservability({
    service: 'web-api',
    version: '0.0.1',
    environment: 'test',
    destination: { write: (line) => lines.push(JSON.parse(line)) },
    spanExporter: spans,
    metricReader: reader,
    ...overrides,
  });

  return { telemetry, lines, spans, metrics, reader };
}

afterEach(async () => {
  await telemetry?.shutdown();

  telemetry = undefined;
  vi.unstubAllEnvs();
});

describe('observability runtime', () => {
  it('records frontend histograms with fixed units without inflating HTTP/job measurements', async () => {
    const f = fixture();
    const { frontendPerformance } = f.telemetry;

    frontendPerformance({
      application: 'web-app',
      screen: 'home',
      measurements: [
        { name: 'cls', value: 0.1 },
        { name: 'lcp', value: 120 },
      ],
    });

    await f.reader.forceFlush();

    const metrics = f.metrics
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics));

    expect(metrics.map((metric) => metric.descriptor.name).sort()).toEqual([
      'frontend.performance.cls',
      'frontend.performance.lcp',
    ]);
    expect(metrics.find((metric) => metric.descriptor.name.endsWith('.cls'))?.descriptor.unit).toBe('1');
    const lcp = metrics.find((metric) => metric.descriptor.name.endsWith('.lcp'))!;

    expect(lcp.descriptor.unit).toBe('ms');
    expect(lcp.dataPoints[0].attributes).toEqual({ 'frontend.application': 'web-app', 'frontend.screen': 'home' });
    expect(lcp.dataPoints[0].value).toMatchObject({ count: 1, sum: 120 });
  });
  it('keeps application work and completion records available when span construction fails', async () => {
    const tracer = vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue({
      startSpan: () => {
        throw new Error(marker);
      },
    } as never);
    const f = fixture();

    tracer.mockRestore();
    const request = f.telemetry.beginHttp();

    expect(request.run(f.telemetry.correlation)).toBeUndefined();
    expect(request.run(f.telemetry.captureJobContext)).toBeUndefined();
    request.finish('success', 200);
    expect(f.lines).toEqual([expect.objectContaining({ event: 'http.request', outcome: 'success' })]);
    expect(f.lines[0]).not.toHaveProperty('traceId');
    const value = await f.telemetry.runJob(undefined, async () => 'completed');

    expect(value).toBe('completed');
    expect(f.spans.getFinishedSpans()).toHaveLength(0);
  });

  it('clamps invalid shutdown deadlines and supports an absent metrics reader', async () => {
    const f = fixture({ metricReader: undefined, spanExporter: undefined });
    const success = await f.telemetry.shutdown(Number.NaN);

    expect(success).toBe(true);
    expect(currentObservability()).toBeUndefined();

    // The unused fixture reader is still owned by this test.
    await f.reader.shutdown();
  });
  it('carries only technical context through serialized jobs and preserves application errors', async () => {
    const f = fixture();
    const http = f.telemetry.beginHttp();
    const carrier = http.run(() => f.telemetry.captureJobContext());
    const boundary = JSON.parse(JSON.stringify({ ...carrier, payload: marker, baggage: marker }));
    const failure = new Error(marker);
    const result = await f.telemetry.runJob(boundary, async () => {
      const current = f.telemetry.correlation();

      expect(current?.traceId).toBe(carrier?.traceId);
      expect(current?.requestId).toBe(carrier?.requestId);
      expect(current?.spanId).not.toBe(carrier?.spanId);

      return 'completed';
    });

    expect(result).toBe('completed');

    await expect(f.telemetry.runJob(boundary, () => Promise.reject(failure), { logCorrelation: false })).rejects.toBe(
      failure,
    );

    http.finish('success', 200);
    const spans = f.spans.getFinishedSpans();

    expect(spans.filter((span) => span.name === 'job.execute')[0].parentSpanContext?.spanId).toBe(carrier?.spanId);
    expect(f.lines[1].outcome).toBe('job_failed');
    expect(Object.keys(f.lines[1]).filter((key) => ['requestId', 'traceId', 'spanId'].includes(key))).toEqual([]);
    expect(JSON.stringify(f.lines)).not.toContain(marker);
    expect(f.telemetry.correlation()).toBeUndefined();
  });

  it('runtime-checks event names, codes, outcomes, and HTTP status before emission', () => {
    const f = fixture();
    const request = f.telemetry.beginHttp();

    f.telemetry.event(marker as never, marker as never);
    request.finish(marker as never, marker as never);
    const cleanup = { scopes: 2, events: 4, tombstones: 1, objects: 3, failures: 0, durationMs: 18, scopeId: marker };

    f.telemetry.vaultHistoryCleanup!(cleanup);
    expect(f.lines[2]).toMatchObject({ event: 'vault.history_cleanup', scopes: 2, events: 4, duration_ms: 18 });
    expect(f.lines[0]).toMatchObject({ event: 'runtime.failed', code: 'none', msg: 'runtime.failed' });
    expect(f.lines[1]).toMatchObject({ event: 'http.request', outcome: 'server_error' });
    expect(f.lines[1]).not.toHaveProperty('status');
    expect(JSON.stringify(f.lines)).not.toContain(marker);
    expect(JSON.stringify(f.spans.getFinishedSpans()[0].attributes)).not.toContain(marker);
  });

  it('reuses one process runtime and isolates failing telemetry sinks', async () => {
    const f = fixture({
      destination: {
        write: () => {
          throw new Error(marker);
        },
      },
      spanExporter: {
        export: () => {
          throw new Error(marker);
        },
        shutdown: () => Promise.resolve(),
      },
    });

    expect(initializeObservability({ service: 'web-gateway', version: '0.0.1' })).toBe(f.telemetry);
    expect(currentObservability()).toBe(f.telemetry);
    expect(() => f.telemetry.event('runtime.started')).not.toThrow();
    const request = f.telemetry.beginHttp();

    request.run(() => expect(f.telemetry.correlation()).toBeDefined());
    expect(() => request.finish('success', 204)).not.toThrow();
    const result = await f.telemetry.runJob(undefined, async () => 42);

    expect(result).toBe(42);
  });

  it.each(['spans', 'metrics', 'logs'] as const)(
    'blocks reinitialization until delayed %s cleanup succeeds after timeout',
    async (sink) => {
      let release: () => void = noop;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const destination = {
        write: () => undefined,
        flush: (callback: () => void) => {
          void pending.then(callback);
        },
      };
      const f = fixture(sink === 'logs' ? { destination } : {});
      const exporter = sink === 'spans' ? f.spans : f.metrics;
      const originalShutdown = exporter.shutdown.bind(exporter);
      const cleanup =
        sink === 'logs'
          ? vi.spyOn(destination, 'flush')
          : vi.spyOn(exporter, 'shutdown').mockImplementation(async () => {
              await pending;

              await originalShutdown();
            });

      try {
        const started = performance.now();
        const first = f.telemetry.shutdown(30);
        const initialize = () => initializeObservability({ service: 'worker', version: '1.2.3' });

        expect(initialize).toThrow('observability_shutdown_incomplete');
        expect(f.telemetry.shutdown(30)).toBe(first);
        const flushed = await first;

        expect(flushed).toBe(false);
        expect(performance.now() - started).toBeLessThan(1000);

        await delay(10);

        expect(currentObservability()).toBe(f.telemetry);
        expect(initialize).toThrow('observability_shutdown_incomplete');
        expect(cleanup).toHaveBeenCalledOnce();
        release();

        await vi.waitFor(() => expect(currentObservability()).toBeUndefined());

        telemetry = initialize();

        expect(telemetry).not.toBe(f.telemetry);
        expect(f.telemetry.shutdown()).toBe(first);
        expect(currentObservability()).toBe(telemetry);
      } finally {
        release();

        await vi.waitFor(() => expect(currentObservability()).not.toBe(f.telemetry));
      }
    },
  );

  it('retains the first initialization and shuts each owned sink down once', async () => {
    const f = fixture();
    const ignoredWrite = vi.fn();
    const spanShutdown = vi.spyOn(f.spans, 'shutdown');
    const readerShutdown = vi.spyOn(f.reader, 'shutdown');
    const repeated = initializeObservability({
      service: 'worker',
      version: '1.2.3',
      environment: 'production',
      destination: { write: ignoredWrite },
    });

    expect(repeated).toBe(f.telemetry);
    repeated.event('runtime.started');
    expect(f.lines[0]).toMatchObject({ service: 'web-api', version: '0.0.1', environment: 'test' });
    expect(ignoredWrite).not.toHaveBeenCalled();
    const first = f.telemetry.shutdown();

    expect(repeated.shutdown()).toBe(first);
    const success = await first;

    expect(success).toBe(true);
    expect(spanShutdown).toHaveBeenCalledOnce();
    expect(readerShutdown).toHaveBeenCalledOnce();
    expect(currentObservability()).toBeUndefined();
    telemetry = initializeObservability({ service: 'worker', version: '1.2.3', destination: { write: ignoredWrite } });

    expect(telemetry).not.toBe(f.telemetry);
    expect(f.telemetry.shutdown()).toBe(first);
    expect(currentObservability()).toBe(telemetry);
  });

  it('supports every public method and request operation as a detached callback', async () => {
    const f = fixture();
    const { event, correlation, beginHttp, captureJobContext, runJob, shutdown } = f.telemetry;
    const { run, finish } = beginHttp();
    const parent = run(correlation);
    const carrier = run(captureJobContext);

    await Promise.resolve('runtime.started' as const).then(event);

    const child = await runJob(carrier, async () => {
      await delay(1);

      return correlation();
    });

    expect(child?.requestId).toBe(parent?.requestId);
    expect(child?.traceId).toBe(parent?.traceId);
    expect(child?.spanId).not.toBe(parent?.spanId);
    expect(correlation()).toBeUndefined();
    expect(captureJobContext()).toBeUndefined();
    finish('success', 200);
    finish('success', 200);
    expect(f.lines.filter((line) => line.event === 'http.request')).toHaveLength(1);
    expect(f.spans.getFinishedSpans()).toHaveLength(2);
    const first = shutdown();

    expect(shutdown()).toBe(first);
    const success = await first;

    expect(success).toBe(true);
  });

  it('isolates overlapping asynchronous jobs invoked through detached methods', async () => {
    const f = fixture();
    const { beginHttp, captureJobContext, correlation, runJob } = f.telemetry;
    const requests = [beginHttp(), beginHttp()];
    const carriers = requests.map((request) => request.run(captureJobContext));
    const results = await Promise.all(
      carriers.map((carrier, index) =>
        runJob(carrier, async () => {
          const before = correlation();

          await delay(index === 0 ? 10 : 1);

          const after = correlation();

          expect(after).toEqual(before);
          expect(after?.requestId).toBe(carrier?.requestId);
          expect(after?.traceId).toBe(carrier?.traceId);

          return after;
        }),
      ),
    );

    expect(new Set(results.map((result) => result?.requestId)).size).toBe(2);
    expect(new Set(results.map((result) => result?.traceId)).size).toBe(2);
    expect(correlation()).toBeUndefined();
    requests.forEach((request) => request.finish('success', 200));
    expect(f.spans.getFinishedSpans()).toHaveLength(4);
  });
  it('starts a fresh job for invalid carriers and records each job metric once', async () => {
    const f = fixture();
    const invalid = { version: 1, requestId: 'SYNTHETIC_PRIVATE_MARKER', traceId: 'f'.repeat(32) };
    const result = await f.telemetry.runJob(invalid, async () => f.telemetry.correlation());

    expect(result?.traceId).not.toBe(invalid.traceId);
    expect(result?.requestId).not.toBe(invalid.requestId);
    expect(Object.isFrozen(result)).toBe(true);

    await f.reader.forceFlush();

    const metrics = f.metrics.getMetrics()[0].scopeMetrics[0].metrics;
    const count = metrics.find((metric) => metric.descriptor.name === 'job.executions');
    const duration = metrics.find((metric) => metric.descriptor.name === 'job.duration');

    expect(count?.dataPoints).toEqual([
      expect.objectContaining({
        value: 1,
        attributes: { operation: 'job.execute', outcome: 'success' },
      }),
    ]);
    expect(duration?.dataPoints).toHaveLength(1);
    expect(f.spans.getFinishedSpans()[0].parentSpanContext).toBeUndefined();
    expect(JSON.stringify(f.lines)).not.toContain('SYNTHETIC_PRIVATE_MARKER');
  });

  it('does not emit a pending operation completion after shutdown has completed', async () => {
    const f = fixture();
    const request = f.telemetry.beginHttp();
    const success = await f.telemetry.shutdown();

    expect(success).toBe(true);
    request.finish('success', 200);
    request.finish('server_error', 500);
    expect(f.lines).toHaveLength(0);
    expect(f.spans.getFinishedSpans()).toHaveLength(0);
  });
});

const noop = () => undefined;

it('exports reviewed HTTP operations and a controlled completion outcome', () => {
  const f = fixture();

  f.telemetry.beginHttp().finish('success', 204, 'auth.email.verify');
  f.telemetry.beginHttp().finish('client_error', 401, 'vault.devices.request');
  f.telemetry.beginHttp().finish('server_error', 503, 'vault.sync.push');
  f.telemetry.beginHttp().finish('aborted', 200, 'vault.sync.pull');
  f.telemetry.beginHttp().finish('client_error', 404, marker);

  const spans = f.spans.getFinishedSpans();

  expect(spans.map(({ name, attributes }) => ({ name, attributes }))).toEqual([
    {
      name: 'http.request',
      attributes: {
        feature: 'auth',
        'error.category': 'none',
        operation: 'auth.email.verify',
        outcome: 'success',
        'http.response.status_code': 204,
      },
    },
    {
      name: 'http.request',
      attributes: {
        feature: 'vault',
        'error.category': 'unauthenticated',
        operation: 'vault.devices.request',
        outcome: 'rejected',
        'http.response.status_code': 401,
      },
    },
    {
      name: 'http.request',
      attributes: {
        feature: 'vault',
        'error.category': 'unavailable',
        operation: 'vault.sync.push',
        outcome: 'error',
        'http.response.status_code': 503,
      },
    },
    {
      name: 'http.request',
      attributes: {
        feature: 'vault',
        'error.category': 'cancelled',
        operation: 'vault.sync.pull',
        outcome: 'cancelled',
        'http.response.status_code': 200,
      },
    },
    {
      name: 'http.request',
      attributes: { operation: 'http.request', outcome: 'client_error', 'http.response.status_code': 404 },
    },
  ]);
  expect(spans[2].status.code).toBe(SpanStatusCode.ERROR);
  expect(spans[3].status.code).toBe(SpanStatusCode.UNSET);
  expect(JSON.stringify(f.lines)).not.toContain(marker);
});

it('records a reviewed realtime operation without adding HTTP attributes', () => {
  const f = fixture();
  const operation = f.telemetry.beginRealtime('realtime.session.subscribe');

  expect(operation.run(() => Boolean(f.telemetry.correlation()))).toBe(true);
  operation.finish('client_error', 403);

  expect(f.spans.getFinishedSpans()).toMatchObject([
    {
      name: 'realtime.operation',
      attributes: {
        feature: 'realtime',
        operation: 'realtime.session.subscribe',
        outcome: 'rejected',
        'error.category': 'forbidden',
      },
    },
  ]);
  expect(f.spans.getFinishedSpans()[0].attributes).not.toHaveProperty('http.response.status_code');
});

it('exports a cancelled span for an aborted HTTP request without a reviewed operation', () => {
  const f = fixture();

  f.telemetry.beginHttp().finish('aborted', 200);

  expect(f.spans.getFinishedSpans()).toMatchObject([
    {
      name: 'http.request',
      attributes: { operation: 'http.request', outcome: 'cancelled', 'http.response.status_code': 200 },
      status: { code: SpanStatusCode.UNSET },
    },
  ]);
  expect(f.lines[0].outcome).toBe('aborted');
});

it('ignores invalid and stopped activity and exports browser errors with only allowed attributes', async () => {
  const f = fixture();

  f.telemetry.frontendActivity({ kind: 'flow', flow: 'recovery', outcome: 'error', durationMs: -1 });
  f.telemetry.frontendActivity({ kind: 'vault_phase', phase: 'code_exchange', outcome: 'error', durationMs: 100 });
  expect(f.spans.getFinishedSpans().map(({ attributes }) => attributes)).toEqual([
    { feature: 'vault', phase: 'code_exchange', outcome: 'error', duration_ms: 100 },
  ]);

  await f.telemetry.shutdown();

  f.telemetry.frontendActivity({ kind: 'session_lost' });
});

it('records runtime outcomes on independent spans and stops recording after shutdown', async () => {
  const f = fixture();

  for (const outcome of ['success', 'cancelled', 'rejected', 'error'] as const) {
    f.telemetry.runtimeActivity({ name: 'status', outcome, durationMs: 31 });
  }

  f.telemetry.runtimeActivity({ name: 'status', outcome: 'success', durationMs: -1 });
  const spans = f.spans.getFinishedSpans();

  expect(spans.map(({ name, attributes }) => [name, attributes])).toEqual(
    ['success', 'cancelled', 'rejected', 'error'].map((outcome) => [
      'agent.runtime',
      { feature: 'runtime', name: 'status', outcome, duration_ms: 31 },
    ]),
  );
  expect(spans.map(({ status }) => status.code)).toEqual([
    SpanStatusCode.OK,
    SpanStatusCode.UNSET,
    SpanStatusCode.ERROR,
    SpanStatusCode.ERROR,
  ]);

  await f.telemetry.shutdown();

  f.telemetry.runtimeActivity({ name: 'status', outcome: 'success', durationMs: 31 });
});

it.each([
  ['devices/approve', 'vault.devices.approve', 200, 'success', 'none'],
  ['devices/approve', 'vault.devices.approve', 401, 'rejected', 'unauthenticated'],
  ['recovery-copies', 'vault.recovery.copies', 200, 'success', 'none'],
  ['recovery-copies', 'vault.recovery.copies', 401, 'rejected', 'unauthenticated'],
] as const)('exports only HTTP metadata for %s (%s, HTTP %s)', async (route, operation, status, outcome, category) => {
  const f = fixture();
  const copy = {
    origin: marker,
    recipient: marker,
    signer: marker,
    membership: marker,
    salt: marker,
    nonce: marker,
    ciphertext: marker,
  };
  const request = {
    method: 'POST',
    path: `/api/vault/tenants/t/scopes/s/domains/d/${route}`,
    body: route === 'devices/approve' ? { recoveryCopy: copy } : {},
  } as Request;
  const outgoing = Object.assign(new EventEmitter(), {
    statusCode: status,
    writableFinished: true,
    setHeader: vi.fn(),
    body: route === 'recovery-copies' && status === 200 ? { copies: [copy] } : {},
  });
  const response = outgoing as unknown as Response;

  httpObservability(f.telemetry)(request, response, () => markHttpOperation(operation)(request, response, noop));
  outgoing.emit('finish');

  const [span] = f.spans.getFinishedSpans();

  expect(span.attributes).toEqual({
    operation,
    feature: 'vault',
    'error.category': category,
    'http.response.status_code': status,
    outcome,
  });
  expect(span.duration).toEqual([expect.any(Number), expect.any(Number)]);
  expect(f.lines).toEqual([
    {
      level: 30,
      service: 'web-api',
      version: '0.0.1',
      environment: 'test',
      event: 'http.request',
      outcome,
      status,
      duration: expect.any(Number),
      requestId: expect.any(String),
      traceId: expect.any(String),
      spanId: expect.any(String),
      msg: 'http.request',
    },
  ]);

  await f.reader.forceFlush();

  const metrics = f.metrics.getMetrics().flatMap(({ scopeMetrics }) => scopeMetrics.flatMap((scope) => scope.metrics));
  const dataPoints = metrics.flatMap((metric) => metric.dataPoints.map(({ attributes }) => attributes));

  expect(dataPoints).toHaveLength(2);
  expect(dataPoints).toEqual(
    Array.from({ length: 2 }, () => ({ operation, outcome, 'http.response.status_code': status })),
  );

  const serialized = JSON.stringify([span.attributes, f.lines, dataPoints]);

  expect(
    [marker, 'recoveryCopy', 'copies', ...Object.keys(copy).filter((key) => key !== 'origin')].every(
      (field) => !serialized.includes(JSON.stringify(field)),
    ),
  ).toBe(true);
});
