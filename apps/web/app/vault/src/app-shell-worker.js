const scope = new URL(self.registration.scope);
const buildAsset =
  /^(?:index\.csr\.html|[^/]+-[\w-]{8}\.(?:js|css|wasm)|media\/[^/]+|brand\/[^/]+\.(?:svg|png|webmanifest))$/;

// Keep this generation in sync with app/shared/storage/local-data.ts.
const localDataGeneration = 1;
// Angular only cleans names under its ngsw:<scope path>: prefix.
const cutoverCache = `nive:vault-cutover:${scope.pathname}:g${localDataGeneration}`;

self.addEventListener('install', (event) => {
  if (!self.registration.active) {
    // A fresh installation has no retiring documents.
    event.waitUntil(caches.open(cutoverCache).catch(() => undefined));
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(refreshCutoverWindows().catch(() => undefined));
});

async function refreshCutoverWindows() {
  const alreadyHandled = await caches.has(cutoverCache);

  if (alreadyHandled) {
    return;
  }

  await caches.open(cutoverCache);

  await self.clients.claim();

  const windows = await self.clients.matchAll({ type: 'window' });

  for (const client of windows) {
    if (client.url.startsWith(scope.href)) {
      // Dispatch navigation after claiming; its response may need activation to finish.
      void client.navigate(client.url).catch(() => undefined);
    }
  }
}

// Keep API and /telemetry requests on the browser's network path before Angular's listener runs.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  const brand = /^\/static\/brand\/([a-z0-9-]+\.svg)$/.exec(pathname);

  if (request.method === 'GET' && origin === scope.origin && request.destination === 'image' && brand) {
    const cachedPath = new URL(`brand/${brand[1]}`, scope).href;

    event.stopImmediatePropagation();
    event.respondWith(
      fetch(request).catch(() => caches.match(cachedPath).then((cached) => cached ?? Response.error())),
    );

    return;
  }

  const inScope = origin === scope.origin && pathname.startsWith(scope.pathname);
  const appRequest = request.mode === 'navigate' || buildAsset.test(pathname.slice(scope.pathname.length));

  if (request.method !== 'GET' || !inScope || !appRequest) {
    event.stopImmediatePropagation();
  }
});

importScripts('./ngsw-worker.js');
