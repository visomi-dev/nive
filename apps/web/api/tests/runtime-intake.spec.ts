import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { initializeObservability } from '@visomi-stack/web-backend-shared';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { expect, it, vi } from 'vitest';

import { createApp } from '../src/app';

const activity = { name: 'nive_summary', outcome: 'rejected', durationMs: 21 };
const marker = 'SYNTHETIC_PRIVATE_RUNTIME_ATTRIBUTE';

it('validates runtime intake and exports only reviewed attributes and the static HTTP operation', async () => {
  const spans = new InMemorySpanExporter();
  const telemetry = initializeObservability({
    service: 'web-api',
    version: '0.0.1',
    environment: 'test',
    destination: { write: () => undefined },
    spanExporter: spans,
  });
  const server = createServer(createApp({ observability: telemetry }));

  try {
    await once(server.listen(0, '127.0.0.1'), 'listening');

    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const report = (body: string, headers: Record<string, string> = {}, query = '') =>
      fetch(`${base}/telemetry/runtime${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      });
    const valid = await report(JSON.stringify(activity));

    expect(valid.status).toBe(202);
    expect(valid.headers.get('cache-control')).toBe('no-store');

    for (const field of [
      'prompt',
      'response',
      'arguments',
      'result',
      'path',
      'vault',
      'deviceId',
      'userId',
      'installId',
      'hash',
    ]) {
      const response = await report(JSON.stringify({ ...activity, [field]: marker }));

      expect(response.status).toBe(400);
      const body = await response.json();

      expect(body).toEqual({ error: 'request_invalid' });
    }

    for (const value of [
      { ...activity, name: marker },
      { ...activity, outcome: 'failed' },
      { ...activity, durationMs: -1 },
    ]) {
      const response = await report(JSON.stringify(value));

      expect(response.status).toBe(400);

      await response.body?.cancel();
    }

    const malformed = await report('{');
    const large = await report(JSON.stringify({ ...activity, arguments: marker.repeat(32) }));
    const query = await report(JSON.stringify(activity), {}, `?userId=${marker}`);

    expect(malformed.status).toBe(400);
    expect(large.status).toBe(413);
    expect(query.status).toBe(400);

    await Promise.all([malformed.body?.cancel(), large.body?.cancel(), query.body?.cancel()]);

    for (const header of ['origin', 'authorization', 'cookie']) {
      const rejected = await report(JSON.stringify(activity), { [header]: marker });

      expect(rejected.status).toBe(403);

      await rejected.body?.cancel();
    }

    const exported = spans.getFinishedSpans();
    const runtime = exported.filter(({ name }) => name === 'agent.runtime');

    expect(
      runtime.map(({ attributes, parentSpanContext, events, links }) => ({
        attributes,
        parentSpanContext,
        events,
        links,
      })),
    ).toEqual([
      {
        attributes: { feature: 'mcp', name: 'nive_summary', outcome: 'rejected', duration_ms: 21 },
        parentSpanContext: undefined,
        events: [],
        links: [],
      },
    ]);

    const operations = exported.filter(({ name }) => name === 'http.request');

    expect(operations.every(({ attributes }) => attributes['operation'] === 'telemetry.runtime')).toBe(true);
    expect(operations[0].attributes).toEqual({
      operation: 'telemetry.runtime',
      feature: 'runtime',
      'error.category': 'none',
      outcome: 'success',
      'http.response.status_code': 202,
    });
    expect(JSON.stringify(exported.map(({ attributes, status }) => ({ attributes, status })))).not.toContain(marker);
  } finally {
    server.closeAllConnections();

    await new Promise<void>((done) => server.close(() => done()));

    await telemetry.shutdown();
  }
});

it('bounds anonymous reports with a process-wide budget even when tracing is unavailable', async () => {
  const server = createServer(createApp());
  const now = vi.spyOn(performance, 'now').mockReturnValue(30_000);

  try {
    await once(server.listen(0, '127.0.0.1'), 'listening');

    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/telemetry/runtime`;
    const report = () =>
      fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(activity),
      });

    for (let i = 0; i < 120; i++) {
      const response = await report();

      expect(response.status).toBe(202);
    }

    const limited = await report();

    expect(limited.status).toBe(429);
    expect(limited.headers.get('cache-control')).toBe('no-store');

    await limited.body?.cancel();

    now.mockReturnValue(90_000);

    const nextWindow = await report();

    expect(nextWindow.status).toBe(202);
  } finally {
    now.mockRestore();
    server.closeAllConnections();

    await new Promise<void>((done) => server.close(() => done()));
  }
});
