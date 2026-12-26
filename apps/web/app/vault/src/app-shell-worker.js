const scope = new URL(self.registration.scope);
const buildAsset =
  /^(?:index\.csr\.html|[^/]+-[\w-]{8}\.(?:js|css|wasm)|media\/[^/]+|brand\/[^/]+\.(?:svg|png|webmanifest))$/;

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
