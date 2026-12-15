import { URL } from 'node:url';

import { z } from 'zod';
import { isHttpOperation } from '@visomi-stack/web-backend-shared';

import {
  aggregateTraces,
  gatewaySpans,
  isAgentActivityKey,
  isHouseholdOperationKey,
  traceOperations,
  traceService,
  type ObservabilitySnapshot,
} from '@visomi-stack/web-shared-observability';

const searchDepth = 100;
const failureLimit = 20;
const windowMs = 24 * 60 * 60 * 1000;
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

  return async (): Promise<ObservabilitySnapshot> => {
    if (connection.state !== 'configured') {
      return { state: connection.state };
    }

    const end = Date.now();
    const start = end - windowMs;
    const deadline = new AbortController();

    try {
      const signal = AbortSignal.any([deadline.signal, AbortSignal.timeout(timeoutMs)]);
      const results = await Promise.all(
        traceOperations.map((operation) => fetchWindow(connection, operation, start, end, signal)),
      );

      const { groups, failures } = aggregateTraces(
        results.flatMap(({ traces }) => traces),
        isHttpOperation,
        {
          start: start * 1000,
          end: end * 1000,
        },
      );
      const remaining = { household: failureLimit, agent: failureLimit, other: failureLimit };
      const recentFailures = failures.filter(({ key }) => {
        const general = isHouseholdOperationKey(key) ? 'household' : 'other';
        const section = isAgentActivityKey(key) ? 'agent' : general;

        if (remaining[section] === 0) {
          return false;
        }

        remaining[section]--;

        return true;
      });

      return {
        state: 'ready',
        limited: results.some(({ limited }) => limited),
        groups,
        failures: recentFailures,
      };
    } catch {
      return { state: 'query_error' };
    } finally {
      deadline.abort();
    }
  };
}

async function fetchWindow(
  { endpoint, headers }: { endpoint: URL; headers: Headers },
  operation: string,
  start: number,
  end: number,
  signal: AbortSignal,
) {
  const url = new URL(endpoint);

  url.search = new URLSearchParams({
    'query.serviceName': traceService,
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
    return { traces: [], limited: false };
  }

  if (!response.ok || !lines.length) {
    throw new Error('jaeger_query_failed');
  }

  // A streaming error can follow otherwise valid envelopes. Reject partial responses.
  const traces = lines.map((line) => envelope.parse(line));
  const traceIds = new Set([...gatewaySpans(traces)].map((span) => span['traceId']));

  return { traces, limited: traceIds.size >= searchDepth };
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
