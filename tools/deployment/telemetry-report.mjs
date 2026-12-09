import { parseArgs } from 'node:util';

import { isHttpOperation } from '../../libs/web/backend/shared/src/lib/observability/lib/http-operations';
import {
  browserFlows,
  browserOutcomes,
  includesValue,
  maximumActivityDurationMs,
  vaultPhases,
} from '../../libs/web/shared/observability/src/lib/activity';

const service = 'web-gateway';
const spanNames = ['http.request', 'frontend.flow', 'frontend.vault.phase', 'auth.session.lost'];
const traceIdPattern = /^(?!0+$)[a-f0-9]{32}$/;
const limit = 100;

class ReportError extends Error {}

export function aggregateTraces(traces, { start = 0, end = Infinity } = {}) {
  const groups = new Map();
  const failures = [];
  const seen = new Set();

  for (const span of gatewaySpans(traces)) {
    const at = Number(BigInt(span.startTimeUnixNano) / 1000n);
    const id = `${span.traceId}/${span.spanId}`;

    if (
      !traceIdPattern.test(span.traceId) ||
      !/^[a-f0-9]{16}$/.test(span.spanId) ||
      seen.has(id) ||
      at < start ||
      at > end
    ) {
      continue;
    }

    seen.add(id);
    const event = classify(span);

    if (!event) {
      continue;
    }

    const key = `${event.kind} ${event.name}`;
    const group = groups.get(key) ?? { count: 0, failed: 0, cancelled: 0, durations: [] };

    group.count++;

    if (event.durationMs !== undefined) {
      group.durations.push(event.durationMs);
    }

    if (event.outcome === 'cancelled') {
      group.cancelled++;
    } else if (event.outcome !== 'success') {
      group.failed++;
      failures.push({ key, outcome: event.outcome, traceId: span.traceId, at });
    }

    groups.set(key, group);
  }

  return {
    groups: [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, group]) => {
        const durations = group.durations.sort((a, b) => a - b);

        return {
          key,
          count: group.count,
          failed: group.failed,
          cancelled: group.cancelled,
          p50: durations[Math.ceil(durations.length * 0.5) - 1],
          p95: durations[Math.ceil(durations.length * 0.95) - 1],
        };
      }),
    failures: failures.sort((a, b) => b.at - a.at || a.traceId.localeCompare(b.traceId)),
  };
}

function classify(span) {
  if (span.name === 'auth.session.lost') {
    return { kind: 'signal', name: 'auth.session.lost', outcome: 'error' };
  }

  const tags = attributes(span.attributes);
  const outcome = tags.get('outcome');

  if (span.name === 'http.request') {
    const operation = tags.get('operation');
    const duration = durationMs(span);

    if (
      isHttpOperation(operation) &&
      includesValue(['success', 'rejected', 'cancelled', 'error'], outcome) &&
      duration !== undefined
    ) {
      return { kind: 'operation', name: operation, outcome, durationMs: duration };
    }

    return undefined;
  }

  const duration = tags.get('duration_ms');

  if (
    !includesValue(browserOutcomes, outcome) ||
    !Number.isFinite(duration) ||
    duration < 0 ||
    duration > maximumActivityDurationMs
  ) {
    return undefined;
  }

  const flow = tags.get('flow');
  const phase = tags.get('phase');

  if (span.name === 'frontend.flow' && includesValue(browserFlows, flow)) {
    return { kind: 'flow', name: flow, outcome, durationMs: duration };
  }

  if (span.name === 'frontend.vault.phase' && includesValue(vaultPhases, phase)) {
    return { kind: 'phase', name: phase, outcome, durationMs: duration };
  }

  return undefined;
}

function durationMs(span) {
  if (typeof span.endTimeUnixNano !== 'string' || !/^\d{1,20}$/.test(span.endTimeUnixNano)) {
    return undefined;
  }

  const nanos = BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano);

  return nanos >= 0n ? Number(nanos) / 1_000_000 : undefined;
}

function attributes(values) {
  return new Map(
    values?.map(({ key, value }) => [
      key,
      value?.stringValue ?? value?.doubleValue ?? (/^\d+$/.test(value?.intValue) ? Number(value.intValue) : undefined),
    ]),
  );
}

function* gatewaySpans(records) {
  for (const { result } of records) {
    const resources = result.resourceSpans.filter(
      (item) => attributes(item.resource?.attributes).get('service.name') === service,
    );
    const spans = resources.flatMap((item) => item.scopeSpans?.flatMap((scope) => scope.spans ?? []) ?? []);

    for (const span of spans) {
      if (typeof span.startTimeUnixNano === 'string' && /^\d{1,20}$/.test(span.startTimeUnixNano)) {
        yield span;
      }
    }
  }
}

const milliseconds = (value) => (value === undefined ? '—' : value.toFixed(1));

export function formatReport({ groups, failures }) {
  if (!groups.length) {
    return 'No matching telemetry in the selected window.';
  }

  const lines = [
    'Operation / flow / phase / signal | Count | Failed % | Cancelled | p50 ms | p95 ms',
    ...groups.map(
      ({ key, count, failed, cancelled, p50, p95 }) =>
        `${key} | ${count} | ${((failed * 100) / count).toFixed(1)}% | ${cancelled} | ${milliseconds(p50)} | ${milliseconds(p95)}`,
    ),
  ];

  if (failures.length) {
    lines.push(
      '',
      'Failures (newest first)',
      ...failures.map(({ key, outcome, traceId }) => `${key} | ${outcome} | ${traceId}`),
    );
  }

  return lines.join('\n');
}

async function fetchWindow(endpoint, headers, operation, start, end) {
  const url = new URL(endpoint);

  url.search = new URLSearchParams({
    'query.serviceName': service,
    'query.operationName': operation,
    'query.startTimeMin': new Date(Math.floor(start / 1000)).toISOString(),
    'query.startTimeMax': new Date(Math.ceil(end / 1000)).toISOString(),
    'query.searchDepth': String(limit),
    'query.rawTraces': 'true',
  });

  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15_000) }).catch(() => {
    throw new ReportError('Jaeger query connection failed.');
  });
  const body = await response.text();
  const result = parseTraceLines(body);
  const empty = result[0]?.error?.message === 'No traces found';

  if (response.status === 404 && empty) {
    return [];
  }

  if (!response.ok) {
    throw new ReportError(`Jaeger query for ${operation} returned HTTP ${response.status}.`);
  }

  if (!result.length || result.some((line) => !Array.isArray(line?.result?.resourceSpans))) {
    throw new ReportError('Jaeger query returned an invalid or partial response.');
  }

  const traceIds = new Set([...gatewaySpans(result)].map((span) => span.traceId));

  if (traceIds.size < limit) {
    return result;
  }

  // Jaeger FindTraces has a search depth but no cursor. Subdivide full windows.
  if (end - start < 1_000_000) {
    throw new ReportError('Jaeger search reached its trace limit within one second. Report would be incomplete.');
  }

  const middle = Math.floor((start + end) / 2);

  const first = await fetchWindow(endpoint, headers, operation, start, middle);
  const second = await fetchWindow(endpoint, headers, operation, middle, end);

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
  const end = Date.now() * 1000;
  const start = end - minutes * 60_000_000;
  const traces = [];

  for (const operation of spanNames) {
    const records = await fetchWindow(endpoint, headers, operation, start, end);

    traces.push(...records);
  }

  console.log(formatReport(aggregateTraces(traces, { start, end })));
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
