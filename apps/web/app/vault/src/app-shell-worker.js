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
  const inScope = origin === scope.origin && pathname.startsWith(scope.pathname);
  const appRequest = request.mode === 'navigate' || buildAsset.test(pathname.slice(scope.pathname.length));

  if (request.method !== 'GET' || !inScope || !appRequest) {
    event.stopImmediatePropagation();
  }
});

const jobId = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const paymentReference = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const locale = scope.pathname === '/app/es/' ? 'es' : 'en';
const noticeText = {
  en: {
    'job-finished': 'Your assistant is done. Tap to see the result.',
    'job-waiting': 'Your assistant needs you to open Nive to continue.',
    test: 'Notifications work on this device.',
    generic: 'You have a new notification.',
    payment: 'You have a payment to review.',
  },
  es: {
    'job-finished': 'Tu asistente de IA terminó. Toca para ver el resultado.',
    'job-waiting': 'Abre Nive para que tu asistente de IA siga con la tarea.',
    test: 'Los avisos funcionan en este dispositivo.',
    generic: 'Tienes un aviso nuevo.',
    payment: 'Tienes un pago por revisar.',
  },
};

function validIdentifier(value, pattern) {
  return typeof value === 'string' && value.length === 36 && pattern.test(value);
}

function readNotice(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.v !== 1) {
    return null;
  }

  const { kind, job, reference } = payload;
  const size = Object.keys(payload).length;

  if (size === 2 && kind === 'test') {
    return { kind };
  }

  if (size !== 3) {
    return null;
  }

  if (kind === 'payment' && validIdentifier(reference, paymentReference)) {
    return { kind, reference };
  }

  if ((kind === 'job-finished' || kind === 'job-waiting') && validIdentifier(job, jobId)) {
    return { kind, job: job.toLowerCase() };
  }

  return null;
}

function pushNotice(event) {
  try {
    return readNotice(event.data?.json());
  } catch {
    return null;
  }
}

async function presentNotice(notice) {
  // Safari requires a visible system notification for every push from Apple's service.
  let canPost = false;

  try {
    if (self.Notification?.permission === 'granted') {
      const subscription = await self.registration.pushManager.getSubscription();

      canPost = !subscription || !new URL(subscription.endpoint).hostname.endsWith('.push.apple.com');
    }
  } catch {
    // If the push service cannot be identified, show the system notification.
  }

  const message = notice ?? { kind: 'generic' };

  if (canPost) {
    const windows = await self.clients.matchAll({ type: 'window' });
    const visible = windows.find((client) => client.url.startsWith(scope.href) && client.visibilityState === 'visible');

    if (visible) {
      visible.postMessage({ type: 'nive:notice', ...message });

      return;
    }
  }

  await self.registration.showNotification('Nive', {
    body: noticeText[locale][message.kind],
    icon: new URL('brand/icon-192.png', scope).href,
    tag: [message.kind, message.job ?? message.reference].filter(Boolean).join(':'),
    ...(notice ? { data: { v: 1, ...notice } } : {}),
  });
}

self.addEventListener('push', (event) => {
  event.stopImmediatePropagation();
  event.waitUntil(presentNotice(pushNotice(event)));
});

self.addEventListener('notificationclick', (event) => {
  event.stopImmediatePropagation();
  event.notification.close();
  const notice = readNotice(event.notification.data);

  event.waitUntil(notice?.reference ? openPaymentNotice(notice.reference) : openNotice(notice?.job));
});

async function openPaymentNotice(reference) {
  const target = new URL(`personal/debts/detail#${reference}`, scope).href;
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const client = windows.find((window) => window.url.startsWith(scope.href));

  if (client) {
    await client.focus().catch(() => undefined);

    const acknowledged = await requestNavigation(client, { type: 'nive:open-payment', reference });

    if (acknowledged) {
      return;
    }
  }

  // Opening a separate document preserves the unlocked app if a window cannot acknowledge the message.
  await self.clients.openWindow(target);
}

async function openNotice(job) {
  const target = new URL(job ? `assistant/jobs/${job}` : 'menu/preferences', scope).href;
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const window = windows.find((client) => client.url.startsWith(scope.href));

  if (window) {
    await window.focus().catch(() => undefined);

    if (!job) {
      return;
    }

    const acknowledged = await requestNavigation(window, { type: 'nive:open', job });

    if (acknowledged || window.url === target) {
      return;
    }

    const navigated = await window.navigate(target).catch(() => null);

    if (navigated) {
      return;
    }
  }

  await self.clients.openWindow(target);
}

function requestNavigation(client, message) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const finish = (acknowledged) => {
      clearTimeout(timeout);
      port1.close();
      resolve(acknowledged);
    };
    const timeout = setTimeout(() => finish(false), 1000);

    port1.onmessage = ({ data }) => {
      if (data === true) {
        finish(true);
      }
    };

    try {
      client.postMessage(message, [port2]);
    } catch {
      port2.close();
      finish(false);
    }
  });
}

importScripts('./ngsw-worker.js');
