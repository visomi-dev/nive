const origin = new URL(process.env['NIVE_WEB_ORIGIN']!);
const address = process.env['E2E_RUNTIME_ADDRESS']!;

if (
  origin.protocol !== 'http:' ||
  origin.hostname !== 'localhost' ||
  !/^2001:db8:[\da-f]+:[\da-f]+::1$/.test(address)
) {
  throw new Error('isolated_runtime_fixture_required');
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

  return fetch(input, { ...init, headers });
};

export {};
