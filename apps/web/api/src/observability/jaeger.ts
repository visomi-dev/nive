import { URL } from 'node:url';

import { z } from 'zod';
import { featureForOperation, isPublicPageOperation } from '@visomi-stack/web-backend-shared';

import {
  aggregateTraces,
  limitedSearchStart,
  realtimeTraceService,
  traceOperations,
  traceService,
  telemetryWindowHours,
  type ObservabilitySnapshot,
  type TelemetrySelection,
  type TelemetryFailure,
} from '@visomi-stack/web-shared-observability';

const searchDepth = 100;
const failureLimit = 20;
const timeoutMs = 5_000;
const responseByteLimit = 2 * 1024 * 1024;

const envelope = z.object({
  result: z.object({ resourceSpans: z.array(z.unknown()).optional() }),
  error: z.never().optional(),
});
const notFound = z.object({ error: z.object({ message: z.literal('No traces found') }) });

function validQueryEndpoint(endpoint: URL | null): endpoint is URL {
  return Boolean(
    endpoint &&
    ['http:', 'https:'].includes(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password &&
    !endpoint.search &&
    !endpoint.hash,
  );
}

function queryConnection(environment: NodeJS.ProcessEnv) {
  const { JAEGER_QUERY_URL: url, JAEGER_QUERY_USERNAME: username, JAEGER_QUERY_PASSWORD: password } = environment;

  if (!url && !username && !password) {
    return { state: 'disabled' } as const;
  }

  const endpoint = URL.parse(url ?? '');
  const usesBasicAuth = Boolean(username) || Boolean(password);
  const validBasicAuth = Boolean(username && password && !username.includes(':'));

  if (!validQueryEndpoint(endpoint) || (usesBasicAuth && !validBasicAuth)) {
    return { state: 'query_error' } as const;
  }

  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/api/v3/traces`;
  const headers = new Headers({ accept: 'application/json' });

  if (usesBasicAuth) {
    headers.set('authorization', `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`);
  }

  return { state: 'configured', endpoint, headers } as const;
}

export function createObservabilityQuery(environment: NodeJS.ProcessEnv) {
  const connection = queryConnection(environment);

  return async (selection: TelemetrySelection = { window: '24h' }): Promise<ObservabilitySnapshot> => {
    if (connection.state !== 'configured') {
      return { state: connection.state };
    }

    const end = Date.now();
    const start = end - telemetryWindowHours[selection.window] * 3_600_000;
    const deadline = new AbortController();

    try {
      const signal = AbortSignal.any([deadline.signal, AbortSignal.timeout(timeoutMs)]);
      const [gateway, realtime] = await Promise.all([
        Promise.all(
          traceOperations.map((operation) =>
            fetchWindow(connection, { service: traceService, operation }, start, end, signal),
          ),
        ),
        fetchWindow(connection, { service: realtimeTraceService, operation: 'realtime.operation' }, start, end, signal),
      ]);
      const startMicros = start * 1000;
      const coveredStart = Math.max(
        startMicros,
        ...[...gateway, realtime].map(({ limitedFrom }) => limitedFrom ?? startMicros),
      );
      const coveredRange = coveredStart < end * 1_000 ? { start: coveredStart / 1_000, end } : null;
      const { backend, usage } = aggregateTraces(
        gateway.flatMap(({ traces }) => traces),
        { featureForOperation, isPublicPageOperation },
        {
          ...selection,
          start: startMicros,
          end: end * 1000,
          realtime: realtime.traces,
          coveredStart,
        },
      );

      return {
        state: 'ready',
        ...(coveredStart > startMicros ? { limited: true, coveredRange } : { limited: false }),
        backend: { ...backend, failures: recentFailures(backend.failures, ['household']) },
        usage: { ...usage, failures: recentFailures(usage.failures, ['runtime', 'mcp']) },
      };
    } catch {
      return { state: 'query_error' };
    } finally {
      deadline.abort();
    }
  };
}

// Keep a separate failure budget for the dedicated Household and Agent sections.
function recentFailures(failures: readonly TelemetryFailure[], dedicated: readonly TelemetryFailure['feature'][]) {
  let general = failureLimit;
  let separate = failureLimit;

  return failures.filter(({ feature }) => {
    if (dedicated.includes(feature)) {
      return separate-- > 0;
    }

    return general-- > 0;
  });
}

async function fetchWindow(
  { endpoint, headers }: { endpoint: URL; headers: Headers },
  { service, operation }: { service: typeof traceService | typeof realtimeTraceService; operation: string },
  start: number,
  end: number,
  signal: AbortSignal,
) {
  const url = new URL(endpoint);

  url.search = new URLSearchParams({
    'query.serviceName': service,
    'query.operationName': operation,
    'query.startTimeMin': new Date(start).toISOString(),
    'query.startTimeMax': new Date(end).toISOString(),
    'query.searchDepth': String(searchDepth),
    'query.rawTraces': 'true',
  }).toString();

  const response = await fetch(url, { headers, signal, redirect: 'error' });
  const body = await readBoundedBody(response);
  const lines: unknown[] = body
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  if (response.status === 404 && lines.length === 1 && notFound.safeParse(lines[0]).success) {
    return { traces: [], limitedFrom: undefined };
  }

  if (!response.ok || !lines.length) {
    throw new Error('jaeger_query_failed');
  }

  // A streaming error can follow otherwise valid envelopes. Reject partial responses.
  const traces = lines.map((line) => envelope.parse(line));
  const limitedFrom = limitedSearchStart(traces, {
    service,
    operation,
    start: start * 1000,
    end: end * 1000,
    limit: searchDepth,
  });

  return { traces, limitedFrom };
}

async function readBoundedBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();

  if (!reader) {
    throw new Error('jaeger_query_failed');
  }

  const decoder = new TextDecoder();
  let bytes = 0;
  let body = '';

  try {
    for (;;) {
      const { value, done } = await reader.read();

      if (done) {
        return body + decoder.decode();
      }

      bytes += value.byteLength;

      if (bytes > responseByteLimit) {
        throw new Error('jaeger_response_too_large');
      }

      body += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
