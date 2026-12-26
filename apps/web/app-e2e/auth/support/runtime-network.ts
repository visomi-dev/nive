import { appendFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import type * as RevokeDiagnostics from './runtime-revoke-diagnostics';

const entry = basename(process.argv[1] ?? '');
const agent = entry === 'agent.mjs';

if (agent) {
  if (process.env['E2E_RUNTIME_OWNED_AGENT'] !== 'true') {
    throw new Error('fixture_requires_owned_runtime_agent');
  }

  // Node consumes these during startup. Keep IPC setup private to this process.
  delete process.env['NODE_CHANNEL_FD'];
  delete process.env['NODE_CHANNEL_SERIALIZATION_MODE'];

  if (!process.connected) {
    process.exit(0);
  }

  // The worker cannot run teardown after SIGKILL.
  process.once('disconnect', () => process.exit(0));
  // Let the agent exit normally once its server has shut down.
  process.channel?.unref();
}

// The CLI starts this preload with Node's native TypeScript loader.
await import(new URL('../../../../../libs/development/testing/src/loopback-origins.cjs', import.meta.url).href);

const origin = new URL(process.env['NIVE_WEB_ORIGIN']!);
const address = process.env['E2E_RUNTIME_ADDRESS']!;
const directory = process.env['NIVE_RUNTIME_DIR']!;
const diagnosticsMarker = process.env['E2E_RUNTIME_DIAGNOSTICS_MARKER'];

if (
  origin.protocol !== 'http:' ||
  origin.hostname !== 'vault.nive.localhost' ||
  !/^2001:db8:[\da-f]+:[\da-f]+::1$/.test(address)
) {
  throw new Error('isolated_runtime_fixture_required');
}

if (diagnosticsMarker && (agent || entry === 'main.mjs')) {
  process.stderr.write(`${diagnosticsMarker} ${entry}\n`);
}

let observeRevoke: ReturnType<typeof RevokeDiagnostics.captureRevokeDiagnostics> | undefined;

if (process.env['E2E_RUNTIME_REVOKE_DIAGNOSTICS'] === 'true' && (agent || entry === 'main.mjs')) {
  try {
    const { captureRevokeDiagnostics }: typeof RevokeDiagnostics = await import(
      new URL('./runtime-revoke-diagnostics.ts', import.meta.url).href
    );

    observeRevoke = captureRevokeDiagnostics(directory, agent);
  } catch {
    // The runtime must still start if diagnostic setup fails.
  }
}

// Keep the CLI and daemon in the same synthetic client's real rate-limit buckets.
const fetch = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);

  if (url.origin !== origin.origin) {
    return fetch(input, init);
  }

  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));

  headers.set('x-forwarded-for', address);

  const response = fetch(input, { ...init, headers });
  const sync = agent && diagnosticsMarker && /\/sync\/(push|pull)$/.exec(url.pathname);

  observeRevoke?.(url.pathname, response);

  return response.then((result) => {
    if (result.status === 429 && url.pathname.startsWith('/api/vault/')) {
      appendFileSync(join(directory, 'vault-429-count'), '1', { mode: 0o600 });
    }

    if (sync) {
      const request = {
        requestId: result.headers.get('x-request-id'),
        operation: `vault.sync.${sync[1]}`,
        status: result.status,
      };

      appendFileSync(join(directory, 'sync-responses.jsonl'), `${JSON.stringify(request)}\n`, { mode: 0o600 });
    }

    return result;
  });
};

export {};
