import '../../libs/development/testing/src/loopback-origins.cjs';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { bcrypt } from 'hash-wasm';

const { startHttpChild } = await import(
  new URL('../../libs/development/testing/src/lib/http-child.ts', import.meta.url)
);
const root = fileURLToPath(new URL('../../', import.meta.url));
const engine = process.env.CONTAINER_ENGINE || (process.env.CI ? 'docker' : 'podman');
const image = 'jaegertracing/jaeger:2.22.0@sha256:4d9387a02389204ef9a256cf291a36cfbae91983010e403b4d300202d07eff2a';
const name = `visomi-jaeger-check-${randomUUID()}`;

const configuration = await readFile(new URL('../../.railway/jaeger.yaml', import.meta.url), 'utf8');
const marker = 'SYNTHETIC_PRIVATE_JAEGER_71d3';
const password = 'synthetic-receiver-password';
const authorization = `Basic ${Buffer.from(`gateway:${password}`).toString('base64')}`;
const passwordHash = await bcrypt({
  password,
  salt: randomBytes(16),
  costFactor: 12,
  outputType: 'encoded',
});
const htpasswd = `gateway:${passwordHash}`;
const directory = await mkdtemp(join(tmpdir(), 'visomi-jaeger-'));
const fixture = join(directory, 'compose.json');
const compose = (...args) =>
  execFileSync(engine, ['compose', '--project-name', name, '--file', fixture, ...args], {
    encoding: 'utf8',
    env: { ...process.env, JAEGER_CONFIG: configuration, JAEGER_HTPASSWD: htpasswd },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
let child;
let fixtureWritten = false;

async function eventually(work) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const result = await work();

      if (result) {
        return result;
      }
    } catch {
      // Container readiness and storage visibility are asynchronous.
    }

    await delay(100);
  }

  throw new Error('jaeger_check_timeout');
}

async function startGateway(endpoint) {
  const reservation = createServer();

  await new Promise((ready) => reservation.listen(0, '127.0.0.1', ready));

  const { port } = reservation.address();

  await new Promise((closed) => reservation.close(closed));

  const main = `http://www.nive.localhost:${port}`;
  const vault = `http://vault.nive.localhost:${port}`;
  const logs = [];
  const gateway = await startHttpChild(
    [
      '--input-type=module',
      '-e',
      `
    await import('./dist/apps/web/gateway/main.js');
    process.on('message', async () => {
      const runtime = globalThis[Symbol.for('visomi-stack.observability.v1')].runtime;
      await runtime.runJob(undefined, async () => undefined);
      try { await runtime.runJob(undefined, async () => { throw new Error('${marker}'); }); } catch {}
      process.disconnect();
      process.kill(process.pid, 'SIGTERM');
    });
  `,
    ],
    {
      cwd: root,
      env: {
        NODE_ENV: 'test',
        PORT: String(port),
        SITE_ORIGIN: main,
        AUTH_ORIGIN: `http://auth.nive.localhost:${port}`,
        VAULT_ORIGIN: vault,
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
        OTEL_EXPORTER_OTLP_HEADERS: `authorization=${encodeURIComponent(authorization)}`,
        OTEL_RESOURCE_ATTRIBUTES: `customer=${marker}`,
        OTEL_SERVICE_NAME: marker,
        OTEL_METRICS_EXPORTER: 'none',
        OTEL_LOGS_EXPORTER: 'none',
      },
    },
  );

  child = gateway.child;

  return {
    origin: vault,
    main,
    async stop(requireFlush = true) {
      const closed = once(gateway.child, 'close', { signal: AbortSignal.timeout(10000) });

      gateway.child.send('finish');
      const [code] = await closed;

      assert.ok(requireFlush ? code === 0 : [0, 1].includes(code), 'Gateway must finish its shutdown path');
      assert.ok(!gateway.stdout.includes(marker), 'Operational logs must exclude synthetic private data');
      for (const line of gateway.stdout.trim().split('\n')) {
        const entry = JSON.parse(line);

        if (entry.traceId) {
          logs.push(entry);
        }
      }
      child = undefined;

      return logs;
    },
  };
}

try {
  assert.match(configuration, /spans: 48h/);

  await writeFile(
    fixture,
    JSON.stringify({
      services: {
        jaeger: {
          image,
          command: ['--config', 'env:JAEGER_CONFIG'],
          user: '0',
          ports: ['127.0.0.1::4318', '127.0.0.1::16686'],
          volumes: ['data:/badger'],
          environment: ['JAEGER_CONFIG', 'JAEGER_HTPASSWD'],
        },
      },
      volumes: { data: {} },
    }),
  );

  fixtureWritten = true;
  compose('up', '--detach');
  const receiver = `http://${compose('port', 'jaeger', '4318')}`;
  let query = `http://${compose('port', 'jaeger', '16686')}`;

  await eventually(async () => {
    const response = await fetch(`${query}/api/v3/services`);

    return response.ok;
  });

  const unauthorized = await fetch(`${receiver}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });

  assert.equal(unauthorized.status, 401, 'The receiver must reject unauthenticated exports');
  const wrongPassword = await fetch(`${receiver}/v1/traces`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Basic ${Buffer.from('gateway:synthetic-incorrect-password').toString('base64')}`,
    },
    body: '{}',
  });

  assert.equal(wrongPassword.status, 401, 'The receiver must reject an incorrect password');
  const gateway = await startGateway(receiver);

  for (const [host, path, status] of [
    [gateway.main, `/missing/${marker}?secret=${marker}`, 404],
    [gateway.origin, '/api/auth/session', 404],
  ]) {
    const response = await fetch(`${host}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${marker}`,
        cookie: `session=${marker}`,
        'user-agent': marker,
        'x-forwarded-for': '192.0.2.100',
        'x-request-id': marker,
        traceparent: `00-${'f'.repeat(32)}-${'f'.repeat(16)}-01`,
        baggage: `private=${marker}`,
      },
      body: JSON.stringify({ private: marker }),
    });

    assert.equal(response.status, status);

    await response.arrayBuffer();
  }
  const configurationResponse = await fetch(`${gateway.main}/telemetry/config`);
  const browserConfiguration = await configurationResponse.json();
  const vaultRequest = await fetch(`${gateway.origin}/api/auth/session`, { headers: { origin: gateway.origin } });

  assert.equal(vaultRequest.status, 503);
  assert.ok(!vaultRequest.headers.has('x-telemetry-context'), 'Vault responses must omit browser correlation.');

  const asset = browserConfiguration.assets.find((entry) => entry.path.startsWith('/_astro/'));

  assert.ok(asset);
  assert.ok(browserConfiguration.assets.every((entry) => !entry.path.endsWith('ngsw-worker.js')));

  const headers = {
    origin: gateway.main,
    'content-type': 'application/json',
    'x-browser-telemetry': browserConfiguration.token,
  };
  const browserReport = await fetch(`${gateway.main}/telemetry/errors`, {
    method: 'POST',
    headers: { ...headers, cookie: marker, authorization: `Bearer ${marker}` },
    body: JSON.stringify({
      application: 'web-site',
      code: 'unhandled_exception',
      kind: 'TypeError',
      screen: 'home',
      location: { asset: asset.id, line: 1, column: 1 },
    }),
  });
  const performanceReport = await fetch(`${gateway.main}/telemetry/performance`, {
    method: 'POST',
    headers: { ...headers, 'user-agent': marker, traceparent: `00-${'f'.repeat(32)}-${'f'.repeat(16)}-01` },
    body: JSON.stringify({ application: 'web-site', screen: 'home', measurements: [{ name: 'lcp', value: 120.5 }] }),
  });
  const vaultIntake = await fetch(`${gateway.origin}/telemetry/activity`, { method: 'POST' });

  assert.equal(browserReport.status, 202);
  assert.equal(performanceReport.status, 202);
  assert.equal(vaultIntake.status, 404);

  const logs = await gateway.stop();
  const verifiedApplications = new Set();
  const performanceApplications = new Set();
  const readTrace = async (id) => {
    const response = await fetch(`${query}/api/v3/traces/${id}?raw_traces=true`);
    const body = await response.text();
    const records = body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

    return records.flatMap((record) => record.result?.resourceSpans ?? [])[0];
  };

  for (const log of logs) {
    const trace = await eventually(() => readTrace(log.traceId));
    const serialized = JSON.stringify(trace);

    assert.ok(!serialized.includes(marker));
    assert.ok(!serialized.includes('f'.repeat(32)));
    assert.deepEqual(trace.resource.attributes.map((attribute) => attribute.key).sort(), [
      'deployment.environment.name',
      'service.name',
      'service.version',
    ]);
    verifyOperationalScopes(trace.scopeSpans, verifiedApplications, performanceApplications);
  }
  const report = execFileSync(process.execPath, ['--import', 'tsx', 'tools/deployment/telemetry-report.mjs'], {
    cwd: root,
    encoding: 'utf8',
    env: { JAEGER_QUERY_URL: query },
  });

  assert.match(report, /operation auth\.session\.read \| 1 \| 0 \| 100\.0%/);
  assert.match(report, /^operation auth\.session\.read \| unavailable \| 1 \| [^|]+ \| [a-f0-9]{32}$/m);
  assert.ok(!report.includes(marker));
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
      import assert from 'node:assert/strict';
      import { createObservabilityQuery } from './apps/web/api/src/observability/jaeger.ts';
      const snapshot = await createObservabilityQuery(process.env)();
      assert.equal(snapshot.state, 'ready');
      assert.ok(snapshot.backend.groups.some(group => group.key === 'operation auth.session.read'));
      const failure = snapshot.backend.failures.find(row => row.key === 'operation auth.session.read');
      assert.match(failure?.traceId ?? '', /^(?!0+$)[a-f0-9]{32}$/);
      assert.ok([...snapshot.backend.groups, ...snapshot.usage.groups].every(group => !Object.hasOwn(group, 'traceId')));
      `,
    ],
    {
      cwd: root,
      env: { TSX_TSCONFIG_PATH: join(root, 'tsconfig.base.json'), JAEGER_QUERY_URL: query },
    },
  );
  assert.deepEqual([...verifiedApplications].sort(), ['web-site']);
  assert.deepEqual([...performanceApplications].sort(), ['web-site']);
  assert.ok(logs.some((log) => log.event === 'job.execute' && log.outcome === 'job_failed'));
  compose('stop', '--timeout', '10', 'jaeger');
  const unavailable = await startGateway(receiver);

  const availableResponse = await fetch(`${unavailable.origin}/healthz`);

  assert.equal(availableResponse.status, 200);

  await unavailable.stop(false);

  compose('start', 'jaeger');

  // Compose may assign a new ephemeral host port after a restart.
  query = `http://${compose('port', 'jaeger', '16686')}`;

  await eventually(() => readTrace(logs[0].traceId));

  console.log(
    'Jaeger authentication, safe HTTP/job/browser traces, vault isolation, shutdown flush, receiver outage, persistence and 48h TTL configuration verified.',
  );
} finally {
  child?.kill('SIGKILL');

  try {
    if (fixtureWritten) {
      compose('down', '--volumes');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function verifyOperationalScopes(scopeSpans, verifiedApplications, performanceApplications) {
  for (const scope of scopeSpans) {
    assert.equal(scope.scope.name, 'visomi-stack.operational');
    for (const span of scope.spans) {
      verifyOperationalSpan(span, verifiedApplications, performanceApplications);
    }
  }
}

function verifyOperationalSpan(span, verifiedApplications, performanceApplications) {
  assert.ok(['http.request', 'job.execute', 'frontend.error', 'frontend.performance'].includes(span.name));
  assert.equal(span.events?.length ?? 0, 0, 'Application spans must not carry events or exceptions');
  assert.equal(span.links?.length ?? 0, 0);

  if (span.name === 'frontend.error') {
    verifiedApplications.add(
      span.attributes.find((attribute) => attribute.key === 'frontend.application').value.stringValue,
    );
  }

  assert.ok(!span.parentSpanId, 'Synthetic operations must generate fresh root traces');

  if (span.name === 'frontend.performance') {
    performanceApplications.add(
      span.attributes.find((attribute) => attribute.key === 'frontend.application').value.stringValue,
    );
    assert.equal(
      span.attributes.find((attribute) => attribute.key === 'frontend.performance.lcp').value.doubleValue,
      120.5,
    );
  }

  assert.ok(!span.status?.message);
  const keys = span.attributes.map((attribute) => attribute.key);

  const allowed = ['operation', 'outcome'];

  switch (span.name) {
    case 'frontend.performance':
      allowed.push(
        'frontend.application',
        'frontend.screen',
        'frontend.performance.lcp',
        'frontend.performance.route_completed',
      );
      break;
    case 'frontend.error':
      allowed.push(
        'frontend.application',
        'frontend.error.code',
        'frontend.error.kind',
        'frontend.screen',
        'frontend.release',
        'code.asset',
        'code.line',
        'code.column',
      );
      break;
    default:
      // Badger's Jaeger model roundtrip uses the legacy HTTP status attribute name.
      allowed.push('http.response.status_code', 'http.status_code', 'feature', 'error.category');
  }

  assert.ok(
    keys.every((key) => allowed.includes(key)),
    `Span attributes must remain allowlisted: ${keys.join(', ')}`,
  );
}
