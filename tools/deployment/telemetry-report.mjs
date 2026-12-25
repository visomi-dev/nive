import { parseArgs } from 'node:util';

import {
  featureForOperation,
  isPublicPageOperation,
} from '../../libs/web/backend/shared/src/lib/observability/lib/http-operations';
import {
  aggregateTraces as summarize,
  limitedSearchStart,
  realtimeTraceService,
  traceOperations,
  traceService,
} from '../../libs/web/shared/observability/src/lib/jaeger-traces';

const limit = 100;

class ReportError extends Error {}

export function aggregateTraces(traces, { start = 0, end = Number.MAX_SAFE_INTEGER, realtime = [] } = {}) {
  const { backend, usage } = summarize(
    traces,
    { featureForOperation, isPublicPageOperation },
    { start, end, realtime },
  );

  return {
    groups: [...backend.groups, ...usage.groups].sort(
      (a, b) => a.feature.localeCompare(b.feature) || a.key.localeCompare(b.key),
    ),
    failures: [...backend.failures, ...usage.failures].sort((a, b) => b.at - a.at || a.key.localeCompare(b.key)),
  };
}

const milliseconds = (value) => (value === null ? '—' : value.toFixed(1));

const metrics = (rows) =>
  rows.map(({ key, count, notFound, failureRate, cancelled, p50, p95, feature }) => {
    const rate = count > notFound ? `${(failureRate * 100).toFixed(1)}%` : '—';

    return `${key} | ${count} | ${notFound} | ${rate} | ${cancelled} | ${milliseconds(p50)} | ${milliseconds(p95)} | ${feature}`;
  });
const recentFailures = (rows) =>
  rows.map(
    ({ key, category, count, at, traceId }) =>
      `${key} | ${category} | ${count} | ${new Date(Math.floor(at / 1_000)).toISOString()} | ${traceId}`,
  );

const isAgent = ({ key }) => key.startsWith('agent ');

export function formatReport({ groups, failures }) {
  if (!groups.length) {
    return 'No matching telemetry in the selected window.';
  }

  const sections = [];

  function addSection(agent, title) {
    const rows = groups.filter((row) => isAgent(row) === agent);
    const recent = failures.filter((row) => isAgent(row) === agent);

    if (!rows.length) {
      return;
    }

    sections.push([title, ...metrics(rows)].join('\n'));

    if (recent.length) {
      sections.push(
        [
          agent ? 'Agent failures (newest first, UTC)' : 'Failures (newest first, UTC)',
          'Activity | Category | Count | Latest occurrence (UTC) | Trace ID',
          ...recentFailures(recent),
        ].join('\n'),
      );
    }
  }

  const columns = 'Count | Not found | Failed % | Cancelled | p50 ms | p95 ms | Feature';

  addSection(false, `Operation / flow / phase / signal / usage | ${columns}`);
  addSection(true, `Agent | ${columns}`);

  return sections.join('\n\n');
}

export async function fetchWindow(endpoint, headers, { service, operation }, start, end) {
  const url = new URL(endpoint);

  url.search = new URLSearchParams({
    'query.serviceName': service,
    'query.operationName': operation,
    'query.startTimeMin': new Date(start).toISOString(),
    'query.startTimeMax': new Date(end).toISOString(),
    'query.searchDepth': String(limit),
    'query.rawTraces': 'true',
  });

  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15_000) }).catch(() => {
    throw new ReportError('Jaeger query connection failed.');
  });
  const body = await response.text();
  const result = parseTraceLines(body);
  const empty = result.length === 1 && result[0]?.error?.message === 'No traces found';

  if (response.status === 404 && empty) {
    return [];
  }

  if (!response.ok) {
    throw new ReportError(`Jaeger query for ${operation} returned HTTP ${response.status}.`);
  }

  if (
    !result.length ||
    result.some((line) => line?.error !== undefined || !Array.isArray(line?.result?.resourceSpans))
  ) {
    throw new ReportError('Jaeger query returned an invalid or partial response.');
  }

  if (limitedSearchStart(result, { service, operation, start: start * 1_000, end: end * 1_000, limit }) === undefined) {
    return result;
  }

  // Jaeger FindTraces has a search depth but no cursor. Subdivide full windows.
  if (end - start <= 1_000) {
    throw new ReportError('Jaeger search reached its trace limit within one second. Report would be incomplete.');
  }

  const middle = Math.floor((start + end) / 2);

  const first = await fetchWindow(endpoint, headers, { service, operation }, start, middle);
  const second = await fetchWindow(endpoint, headers, { service, operation }, middle, end);

  return [...first, ...second];
}

function parseTraceLines(body) {
  try {
    return body
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function lookbackMinutes() {
  const { values } = parseArgs({ options: { since: { type: 'string', default: '24h' } } });
  const parts = /^(\d+)(m|h|d)$/.exec(values.since);
  const minutes = parts && Number(parts[1]) * { m: 1, h: 60, d: 1440 }[parts[2]];

  if (!minutes || minutes > 48 * 60) {
    throw new ReportError('Use --since with a duration from 1m to 48h.');
  }

  return minutes;
}

function queryConnection() {
  const endpoint = URL.canParse(process.env.JAEGER_QUERY_URL) ? new URL(process.env.JAEGER_QUERY_URL) : undefined;

  if (
    !endpoint ||
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new ReportError('Set JAEGER_QUERY_URL to the private Jaeger query base URL.');
  }

  const { JAEGER_QUERY_USERNAME: username, JAEGER_QUERY_PASSWORD: password } = process.env;

  if ((username || password) && (!username || !password || username.includes(':'))) {
    throw new ReportError('Set both JAEGER_QUERY_USERNAME and JAEGER_QUERY_PASSWORD for Basic authentication.');
  }

  const headers = username
    ? { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` }
    : {};

  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/api/v3/traces`;

  return { endpoint, headers };
}

async function main() {
  const minutes = lookbackMinutes();
  const { endpoint, headers } = queryConnection();
  const end = Date.now();
  const start = end - minutes * 60_000;
  const traces = [];

  for (const operation of traceOperations) {
    const records = await fetchWindow(endpoint, headers, { service: traceService, operation }, start, end);

    traces.push(...records);
  }

  const realtime = await fetchWindow(
    endpoint,
    headers,
    { service: realtimeTraceService, operation: 'realtime.operation' },
    start,
    end,
  );

  console.log(formatReport(aggregateTraces(traces, { start: start * 1_000, end: end * 1_000, realtime })));
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    // Only print errors created here. Network responses and argument errors may contain private values.
    console.error(error instanceof ReportError ? error.message : 'Unable to generate report. Use --since 24h.');
    process.exitCode = 1;
  }
}
