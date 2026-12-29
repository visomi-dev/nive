import { URL } from 'node:url';

import { z } from 'zod';
import { featureForOperation, isPublicPageOperation } from '@visomi-stack/web-backend-shared';

import {
  aggregateTraces,
  reachedTraceLimit,
  telemetryBucketCount,
  realtimeTraceService,
  traceOperations,
  traceService,
  telemetryWindowHours,
  type ObservabilitySnapshot,
  type TelemetrySelection,
  type TelemetryCoverage,
  type TelemetryFailure,
} from '@visomi-stack/web-shared-observability';

// A four-hour bucket at 105 traces per ten minutes can hold about 2,520 traces.
const bucketDepth = 3_000;
const activityDepth = 500;
const failureLimit = 20;
const concurrency = 3;
const searchTimeoutMs = 2_500;
const snapshotTimeoutMs = 10_000;
const responseByteLimit = 4 * 1024 * 1024;
const snapshotByteLimit = 48 * 1024 * 1024;

const span = z.object({
  name: z.string(),
  traceId: z.string(),
  spanId: z.string(),
  startTimeUnixNano: z.string(),
  endTimeUnixNano: z.string(),
  attributes: z.array(z.unknown()).optional(),
});
const resourceSpans = z.object({
  resource: z.object({ attributes: z.array(z.unknown()).optional() }),
  scopeSpans: z.array(z.object({ spans: z.array(span) })),
});
const envelope = z.object({
  result: z.object({ resourceSpans: z.array(resourceSpans).optional() }),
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
    const width = (end - start) / telemetryBucketCount;
    const buckets = Array.from({ length: telemetryBucketCount }, (_, index) => {
      const range = { start: start + index * width, end: start + (index + 1) * width, depth: bucketDepth };

      return {
        http: { service: traceService, operation: 'http.request', ...range },
        embeddedRealtime: { service: traceService, operation: 'realtime.operation', ...range },
        realtime: { service: realtimeTraceService, operation: 'realtime.operation', ...range },
      } satisfies Record<string, Search>;
    });
    const activity = traceOperations
      .filter((operation) => operation !== 'http.request' && operation !== 'realtime.operation')
      .map<Search>((operation) => ({ service: traceService, operation, start, end, depth: activityDepth }));

    // Start with current traffic and whole-window activity before working back through older buckets.
    const [newest, ...older] = [...buckets].reverse();
    const searches = [...Object.values(newest), ...activity, ...older.flatMap((bucket) => Object.values(bucket))];
    const signal = AbortSignal.timeout(snapshotTimeoutMs);
    const budget = { remaining: snapshotByteLimit };
    const results = new Map<Search, SearchResult>();
    let next = 0;

    const configured = connection;

    async function search() {
      while (!signal.aborted && budget.remaining > 0 && next < searches.length) {
        const query = searches[next++];

        try {
          const result = await fetchWindow(configured, query, signal, budget);

          results.set(query, result);
        } catch {
          // A rejected search contributes no data. Other searches can still use the remaining budget.
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, search));

    if (!results.size) {
      return { state: 'query_error' };
    }

    const gateway: SearchResult['traces'][] = [];
    const realtimeTraces: SearchResult['traces'][] = [];

    for (const [query, { traces }] of results) {
      (query.service === traceService ? gateway : realtimeTraces).push(traces);
    }

    const searchCoverage = (query: Search) => results.get(query)?.coverage ?? 'unavailable';
    const { backend, usage } = aggregateTraces(
      gateway.flat(),
      { featureForOperation, isPublicPageOperation },
      {
        ...selection,
        start: start * 1000,
        end: end * 1000,
        realtime: realtimeTraces.flat(),
        coverage: {
          http: buckets.map(({ http }) => searchCoverage(http)),
          realtime: buckets.map(({ embeddedRealtime, realtime }) =>
            combinedCoverage(searchCoverage(embeddedRealtime), searchCoverage(realtime)),
          ),
        },
      },
    );

    return {
      state: 'ready',
      incomplete: searches.some((query) => searchCoverage(query) !== 'complete'),
      backend: { ...backend, failures: recentFailures(backend.failures, ['household']) },
      usage: { ...usage, failures: recentFailures(usage.failures, ['runtime', 'mcp']) },
    };
  };
}

type Search = {
  service: typeof traceService | typeof realtimeTraceService;
  operation: string;
  start: number;
  end: number;
  depth: number;
};
type SearchResult = {
  traces: z.infer<typeof envelope>[];
  coverage: Exclude<TelemetryCoverage, 'unavailable'>;
};

function combinedCoverage(left: TelemetryCoverage, right: TelemetryCoverage): TelemetryCoverage {
  return left === right ? left : 'partial';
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
  { service, operation, start, end, depth }: Search,
  deadline: AbortSignal,
  budget: { remaining: number },
): Promise<SearchResult> {
  const url = new URL(endpoint);

  url.search = new URLSearchParams({
    'query.serviceName': service,
    'query.operationName': operation,
    'query.startTimeMin': new Date(start).toISOString(),
    'query.startTimeMax': new Date(end).toISOString(),
    'query.searchDepth': String(depth),
    'query.rawTraces': 'true',
  }).toString();

  const signal = AbortSignal.any([deadline, AbortSignal.timeout(searchTimeoutMs)]);
  const response = await fetch(url, { headers, signal, redirect: 'error' });
  const body = await readBoundedBody(response, budget);

  signal.throwIfAborted();
  const lines: unknown[] = body
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  if (response.status === 404 && lines.length === 1 && notFound.safeParse(lines[0]).success) {
    return { traces: [], coverage: 'complete' };
  }

  if (!response.ok || !lines.length) {
    throw new Error('jaeger_query_failed');
  }

  // A streaming error can follow otherwise valid envelopes. Reject partial responses.
  const traces = lines.map((line) => envelope.parse(line));
  const capped = reachedTraceLimit(traces, {
    service,
    operation,
    start: start * 1000,
    end: end * 1000,
    limit: depth,
  });

  return { traces, coverage: capped ? 'partial' : 'complete' };
}

async function readBoundedBody(response: Response, budget: { remaining: number }): Promise<string> {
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
      budget.remaining -= value.byteLength;

      if (budget.remaining < 0) {
        throw new Error('jaeger_snapshot_too_large');
      }

      if (bytes > responseByteLimit) {
        throw new Error('jaeger_response_too_large');
      }

      body += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);

    throw error;
  } finally {
    reader.releaseLock();
  }
}
