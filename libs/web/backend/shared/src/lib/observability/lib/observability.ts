import { randomUUID } from 'node:crypto';

import { ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags, createContextKey, trace } from '@opentelemetry/api';
import type { Context, Counter, Histogram, Span, Tracer } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import type { IMetricReader } from '@opentelemetry/sdk-metrics';
import { AlwaysOnSampler, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import type { SpanExporter } from '@opentelemetry/sdk-trace';
import pino from 'pino';
import type { DestinationStream, Logger } from 'pino';
import { createInjector, inject, InjectionToken } from '@visomi-stack/backend-shared';

import {
  environment,
  errorCode,
  isolate,
  jobContext,
  operationErrorCategory,
  outcome as approvedOutcome,
  runtimeEvent,
  service,
  statusCode,
  version,
} from './policy';
import type { Correlation, Environment, ErrorCode, Operation, Outcome, RuntimeEvent, Service } from './policy';
import { otlpSpanProcessors } from './otlp';
import { featureForOperation, type HttpOperation } from './http-operations';

import {
  browserFlowFeature,
  browserPerformanceMetrics,
  browserUsageFeature,
  isBrowserActivity,
  productFlowFeature,
  runtimeActivityFeature,
  runtimeActivitySchema,
} from '@visomi-stack/web-shared-observability';
import type {
  BrowserActivity,
  RuntimeActivity,
  RuntimeOutcome,
  BrowserErrorReport,
  BrowserPerformanceMetric,
  BrowserPerformanceReport,
} from '@visomi-stack/web-shared-observability';

export type ObservabilityOptions = {
  service: Service;
  version: string;
  environment?: string;
  destination?: DestinationStream;
  spanExporter?: SpanExporter;
  metricReader?: IMetricReader;
};

const registryKey = Symbol.for('visomi-stack.observability.v1');
const requestKey = createContextKey('visomi-stack.request');
const httpOutcome = {
  success: 'success',
  client_error: 'rejected',
  server_error: 'error',
  aborted: 'cancelled',
  job_failed: 'error',
} satisfies Record<Outcome, string>;

type Registry = { runtime?: Observability; shuttingDown?: boolean };

const OBSERVABILITY_OPTIONS = new InjectionToken<ObservabilityOptions>('observability options');
const OBSERVABILITY_STATE = new InjectionToken<Registry>('observability state');

function registry(): Registry {
  const host = globalThis as typeof globalThis & { [registryKey]?: Registry };

  return (host[registryKey] ??= {});
}

export function currentObservability(): Observability | undefined {
  return registry().runtime;
}

export function initializeObservability(options: ObservabilityOptions): Observability {
  const state = registry();

  if (state.runtime) {
    if (state.shuttingDown) {
      throw new Error('observability_shutdown_incomplete');
    }

    return state.runtime;
  }

  const runtime = createInjector([
    { provide: OBSERVABILITY_OPTIONS, useValue: options },
    { provide: OBSERVABILITY_STATE, useValue: state },
    ObservabilityRuntime,
  ]).get<ObservabilityRuntime>(ObservabilityRuntime);

  state.runtime = runtime;

  return runtime;
}

class ObservabilityRuntime implements Observability {
  private readonly state = inject<Registry>(OBSERVABILITY_STATE);

  private readonly manager: AsyncLocalStorageContextManager;
  private readonly metadata: { service: Service; version: string; environment: Environment };
  private readonly logger: Logger;
  private readonly provider: TracerProvider;
  private readonly meterProvider: MeterProvider;
  private readonly tracer: Tracer;
  private readonly httpCount: Counter;
  private readonly httpDuration: Histogram;
  private readonly jobCount: Counter;
  private readonly jobDuration: Histogram;
  private readonly frontendMeasurements: Map<BrowserPerformanceMetric, Histogram>;

  private stopped = false;
  private shutdownPromise: Promise<boolean> | undefined;

  constructor() {
    const options = inject<ObservabilityOptions>(OBSERVABILITY_OPTIONS);
    const spanProcessors = options.spanExporter
      ? [new SimpleSpanProcessor({ exporter: options.spanExporter })]
      : otlpSpanProcessors(process.env);

    this.manager = new AsyncLocalStorageContextManager().enable();
    this.metadata = {
      service: service(options.service),
      version: version(options.version),
      environment: environment(options.environment),
    };
    const resource = resourceFromAttributes({
      'service.name': this.metadata.service,
      'service.version': this.metadata.version,
      'deployment.environment.name': this.metadata.environment,
    });

    this.logger = pino({ base: null, timestamp: false }, options.destination);
    this.provider = new TracerProvider({
      resource,
      sampler: new AlwaysOnSampler(),
      spanProcessors,
      spanLimits: { eventCountLimit: 0, linkCountLimit: 0, attributeCountLimit: 16 },
    });
    this.meterProvider = new MeterProvider({ resource, readers: options.metricReader ? [options.metricReader] : [] });
    this.tracer = this.provider.getTracer('visomi-stack.operational', this.metadata.version);
    const meter = this.meterProvider.getMeter('visomi-stack.operational', this.metadata.version);

    this.httpCount = meter.createCounter('http.server.requests');
    this.httpDuration = meter.createHistogram('http.server.request.duration', { unit: 's' });
    this.jobCount = meter.createCounter('job.executions');
    this.jobDuration = meter.createHistogram('job.duration', { unit: 's' });
    this.frontendMeasurements = new Map(
      browserPerformanceMetrics.map((name) => [
        name,
        meter.createHistogram(`frontend.performance.${name}`, { unit: name === 'cls' ? '1' : 'ms' }),
      ]),
    );

    // Public methods remain safe to pass as callbacks, as the original closures were.
    this.event = this.event.bind(this);
    this.correlation = this.correlation.bind(this);
    this.beginHttp = this.beginHttp.bind(this);
    this.captureJobContext = this.captureJobContext.bind(this);
    this.runJob = this.runJob.bind(this);
    this.frontendError = this.frontendError.bind(this);
    this.frontendPerformance = this.frontendPerformance.bind(this);
    this.frontendActivity = this.frontendActivity.bind(this);
    this.runtimeActivity = this.runtimeActivity.bind(this);
    this.shutdown = this.shutdown.bind(this);
  }

  event(name: RuntimeEvent, code: ErrorCode = 'none'): void {
    isolate(() =>
      this.logger.info({ ...this.metadata, event: runtimeEvent(name), code: errorCode(code) }, runtimeEvent(name)),
    );
  }

  vaultHistoryCleanup({ scopes, events, tombstones, objects, failures, durationMs }: VaultHistoryCleanupCounts): void {
    isolate(() =>
      this.logger.info(
        {
          ...this.metadata,
          event: 'vault.history_cleanup',
          scopes,
          events,
          tombstones,
          objects,
          failures,
          duration_ms: durationMs,
        },
        'vault.history_cleanup',
      ),
    );
  }

  correlation(ctx = this.manager.active()): Correlation | undefined {
    const requestId = ctx.getValue(requestKey);
    const span = trace.getSpanContext(ctx);

    if (typeof requestId !== 'string' || !span) {
      return;
    }

    return Object.freeze({ requestId, traceId: span.traceId, spanId: span.spanId });
  }

  beginHttp(): ReturnType<Observability['beginHttp']> {
    return this.begin('http.request');
  }

  beginRealtime(label: Extract<HttpOperation, `realtime.${string}`>) {
    const operation = this.begin('realtime.operation');

    return {
      finish: (result: Outcome, status?: number) => operation.finish(result, status, label),
      run: operation.run,
    };
  }

  frontendError(report: Omit<BrowserErrorReport, 'correlation'> & { release: string }, parent?: Correlation): void {
    const approved = jobContext(parent ? { version: 1, ...parent } : undefined);
    const ctx = approved
      ? trace.setSpanContext(ROOT_CONTEXT, {
          traceId: approved.traceId,
          spanId: approved.spanId,
          traceFlags: TraceFlags.SAMPLED,
          isRemote: true,
        })
      : ROOT_CONTEXT;
    const operation = this.begin('frontend.error', ctx);

    isolate(() =>
      trace.getSpan(operation.ctx)?.setAttributes({
        'frontend.application': report.application,
        'frontend.error.code': report.code,
        'frontend.error.kind': report.kind,
        'frontend.screen': report.screen,
        'frontend.release': report.release,
        ...(report.location
          ? {
              'code.asset': report.location.asset,
              'code.line': report.location.line,
              'code.column': report.location.column,
            }
          : {}),
      }),
    );
    operation.finish('client_error');
  }

  captureJobContext(): ReturnType<Observability['captureJobContext']> {
    const ids = this.correlation();

    return ids ? Object.freeze({ version: 1 as const, ...ids }) : undefined;
  }

  frontendPerformance(report: BrowserPerformanceReport): void {
    const operation = this.begin('frontend.performance');
    const attributes = { 'frontend.application': report.application, 'frontend.screen': report.screen };

    isolate(() => trace.getSpan(operation.ctx)?.setAttributes(attributes));
    for (const { name, value } of report.measurements) {
      isolate(() => trace.getSpan(operation.ctx)?.setAttribute(`frontend.performance.${name}`, value));
      isolate(() => this.frontendMeasurements.get(name)!.record(value, attributes, ROOT_CONTEXT));
    }
    operation.finish('success');
  }

  frontendActivity(report: BrowserActivity): void {
    if (this.stopped || !isBrowserActivity(report)) {
      return;
    }

    isolate(() => {
      if (report.kind === 'session_lost') {
        this.tracer.startSpan('auth.session.lost', { attributes: { feature: 'auth' } }, ROOT_CONTEXT).end();

        return;
      }

      if (report.kind === 'usage') {
        this.tracer
          .startSpan(
            'frontend.usage',
            { attributes: { feature: browserUsageFeature(report.event), event: report.event } },
            ROOT_CONTEXT,
          )
          .end();

        return;
      }

      if (report.kind === 'product_usage') {
        this.tracer
          .startSpan(
            'frontend.product.usage',
            { attributes: { feature: productFlowFeature(report.feature), flow: report.feature, event: report.event } },
            ROOT_CONTEXT,
          )
          .end();

        return;
      }

      if (report.kind === 'product_flow') {
        const span = this.tracer.startSpan(
          'frontend.product.flow',
          {
            attributes: {
              feature: productFlowFeature(report.flow),
              flow: report.flow,
              phase: report.phase,
              outcome: report.outcome,
              duration_ms: report.durationMs,
            },
          },
          ROOT_CONTEXT,
        );

        this.finishActivity(span, report.outcome);

        return;
      }

      const span = this.tracer.startSpan(
        report.kind === 'flow' ? 'frontend.flow' : 'frontend.vault.phase',
        {
          attributes: {
            feature: report.kind === 'flow' ? browserFlowFeature(report.flow) : 'vault',
            outcome: report.outcome,
            duration_ms: report.durationMs,
            ...(report.kind === 'flow'
              ? { flow: report.flow }
              : {
                  phase: report.phase,
                  ...(report.temperature && { temperature: report.temperature }),
                  ...(report.prfOutputs && { prf_outputs: report.prfOutputs }),
                }),
          },
        },
        ROOT_CONTEXT,
      );

      this.finishActivity(span, report.outcome);
    });
  }

  runtimeActivity(activity: RuntimeActivity): void {
    if (this.stopped) {
      return;
    }

    isolate(() => {
      const report = runtimeActivitySchema.safeParse(activity);

      if (!report.success) {
        return;
      }

      const { name, outcome, durationMs } = report.data;
      const span = this.tracer.startSpan(
        'agent.runtime',
        { attributes: { feature: runtimeActivityFeature(name), name, outcome, duration_ms: durationMs } },
        ROOT_CONTEXT,
      );

      this.finishActivity(span, outcome);
    });
  }

  async runJob<T>(carrier: unknown, work: () => Promise<T>, options?: { logCorrelation: boolean }): Promise<T> {
    const incoming = jobContext(carrier);
    const parent: Context = incoming
      ? trace.setSpanContext(ROOT_CONTEXT, {
          traceId: incoming.traceId,
          spanId: incoming.spanId,
          traceFlags: TraceFlags.SAMPLED,
          isRemote: true,
        })
      : ROOT_CONTEXT;
    const job = this.begin('job.execute', parent, incoming?.requestId, options?.logCorrelation);

    return job.run(async () => {
      try {
        const result = await work();

        job.finish('success');

        return result;
      } catch (error) {
        job.finish('job_failed');

        throw error;
      }
    });
  }

  shutdown(timeoutMs = 1000): Promise<boolean> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    // Only the registered runtime can start shutdown; repeated calls returned above.
    this.state.shuttingDown = true;

    const timeout = Number.isFinite(timeoutMs) ? Math.min(5000, Math.max(1, timeoutMs)) : 1000;

    this.shutdownPromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (success: boolean) => {
        if (settled) {
          return;
        }

        settled = true;
        this.stopped = true;
        clearTimeout(timer);
        this.manager.disable();

        resolve(success);
      };
      const timer = setTimeout(() => done(false), timeout);
      const flushLogs = new Promise<void>((flushResolve, flushReject) => {
        try {
          this.logger.flush((error) => {
            if (error) {
              flushReject();
            } else {
              flushResolve();
            }
          });
        } catch {
          flushReject();
        }
      });

      void Promise.allSettled([
        Promise.resolve().then(() => this.provider.shutdown()),
        Promise.resolve().then(() => this.meterProvider.shutdown()),
        flushLogs,
      ]).then((results) => {
        const success = results.every((result) => result.status === 'fulfilled');

        // A caller timeout does not prove that the owned resources have stopped.
        if (success && this.state.runtime === this) {
          this.state.runtime = undefined;
          this.state.shuttingDown = false;
        }

        done(success);
      });
    });

    return this.shutdownPromise;
  }

  private finishActivity(span: Span, outcome: RuntimeOutcome): void {
    if (outcome !== 'cancelled') {
      span.setStatus({ code: outcome === 'success' ? SpanStatusCode.OK : SpanStatusCode.ERROR });
    }

    span.end();
  }

  private begin(operation: Operation, parent = ROOT_CONTEXT, requestId: string = randomUUID(), logCorrelation = true) {
    let span: Span | undefined;

    isolate(() => {
      let kind = SpanKind.INTERNAL;

      if (operation === 'http.request') {
        kind = SpanKind.SERVER;
      } else if (operation === 'job.execute') {
        kind = SpanKind.CONSUMER;
      }

      span = this.tracer.startSpan(operation, { kind }, parent);
    });

    const ctx = (span ? trace.setSpan(parent, span) : parent).setValue(requestKey, requestId);
    const started = performance.now();
    let completed = false;
    const finish = (result: Outcome, rawStatus?: number, label?: string): void => {
      if (completed || this.stopped) {
        return;
      }

      completed = true;
      const feature =
        operation === 'http.request' || operation === 'realtime.operation' ? featureForOperation(label) : undefined;
      const safeOutcome = approvedOutcome(result);
      const outcome = feature ? httpOutcome[safeOutcome] : safeOutcome;
      const spanOutcome = operation === 'http.request' && outcome === 'aborted' ? httpOutcome.aborted : outcome;
      const status = statusCode(rawStatus);
      const duration = Math.max(0, (performance.now() - started) / 1000);
      const attributes = {
        operation: feature ? label : operation,
        outcome,
        ...(status === undefined || operation !== 'http.request' ? {} : { 'http.response.status_code': status }),
      };
      const ids = logCorrelation ? this.correlation(ctx) : undefined;

      isolate(() =>
        this.logger.info(
          {
            ...this.metadata,
            event: operation,
            outcome,
            duration,
            ...(status === undefined ? {} : { status }),
            ...(ids ?? {}),
          },
          operation,
        ),
      );

      if (operation === 'http.request' || operation === 'job.execute') {
        isolate(() => (operation === 'http.request' ? this.httpCount : this.jobCount).add(1, attributes, ROOT_CONTEXT));
        isolate(() =>
          (operation === 'http.request' ? this.httpDuration : this.jobDuration).record(
            duration,
            attributes,
            ROOT_CONTEXT,
          ),
        );
      }

      isolate(() =>
        span?.setAttributes({
          ...attributes,
          outcome: spanOutcome,
          ...(feature && { feature, 'error.category': operationErrorCategory(safeOutcome, status) }),
        }),
      );

      if (spanOutcome !== 'cancelled') {
        isolate(() => span?.setStatus({ code: spanOutcome === 'success' ? SpanStatusCode.OK : SpanStatusCode.ERROR }));
      }

      isolate(() => span?.end());
    };

    return { ctx, finish, run: <T>(work: () => T): T => this.manager.with(ctx, work) };
  }
}

type VaultHistoryCleanupCounts = {
  scopes: number;
  events: number;
  tombstones: number;
  objects: number;
  failures: number;
  durationMs: number;
};

export type Observability = {
  frontendActivity: (report: BrowserActivity) => void;
  runtimeActivity: (report: RuntimeActivity) => void;
  frontendPerformance: (report: BrowserPerformanceReport) => void;
  frontendError: (report: Omit<BrowserErrorReport, 'correlation'> & { release: string }, parent?: Correlation) => void;
  event: (name: RuntimeEvent, code?: ErrorCode) => void;
  vaultHistoryCleanup?: (counts: VaultHistoryCleanupCounts) => void;
  correlation: () => Correlation | undefined;
  beginRealtime: (label: Extract<HttpOperation, `realtime.${string}`>) => {
    run: <T>(work: () => T) => T;
    finish: (outcome: Outcome, status?: number) => void;
  };
  beginHttp: () => {
    run: <T>(work: () => T) => T;
    finish: (outcome: Outcome, status?: number, label?: string) => void;
  };
  captureJobContext: () => (Correlation & { readonly version: 1 }) | undefined;
  runJob: <T>(carrier: unknown, work: () => Promise<T>, options?: { logCorrelation: boolean }) => Promise<T>;
  shutdown: (timeoutMs?: number) => Promise<boolean>;
};
