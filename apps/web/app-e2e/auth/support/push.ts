import { randomBytes, randomUUID } from 'node:crypto';

import { expect, type BrowserContext, type CDPSession, type Worker } from '@playwright/test';
import { generateVAPIDKeys } from 'web-push';

type NotificationWorkerScope = EventTarget & {
  registration: ServiceWorkerRegistration;
  clients: {
    matchAll: (options: {
      type: 'window';
      includeUncontrolled?: boolean;
    }) => Promise<{ url: string; visibilityState: DocumentVisibilityState }[]>;
  };
  WindowClient: { prototype: { focus: () => Promise<unknown> } };
  NotificationEvent: new (type: string, init: { notification: Notification }) => Event;
};

export async function fakePush(context: BrowserContext, permission: NotificationPermission) {
  await context.addInitScript(
    ({ initial, endpoint, keys }) => {
      const permissionKey = 'synthetic-push-permission';
      const prompts = 'synthetic-push-prompts';
      const makeSubscription = (storageKey: string, url: string) => ({
        endpoint: url,
        options: { applicationServerKey: null },
        toJSON: () => ({ endpoint: url, keys }),
        unsubscribe: async () => {
          localStorage.removeItem(storageKey);

          return true;
        },
      });

      Object.defineProperty(Notification, 'permission', {
        configurable: true,
        get: () => localStorage.getItem(permissionKey) ?? initial,
      });
      Object.defineProperty(Notification, 'requestPermission', {
        configurable: true,
        value: async () => {
          localStorage.setItem(prompts, String(Number(localStorage.getItem(prompts)) + 1));
          localStorage.setItem(permissionKey, 'granted');

          return 'granted';
        },
      });

      if (!window.PushManager) {
        Object.defineProperty(window, 'PushManager', { configurable: true, value: class PushManager {} });
      }

      Object.defineProperty(ServiceWorkerRegistration.prototype, 'pushManager', {
        configurable: true,
        get(this: ServiceWorkerRegistration) {
          const { scope } = this;
          const storageKey = `synthetic-push:${new URL(scope).pathname}`;

          return {
            getSubscription: async () => {
              const url = localStorage.getItem(storageKey);

              return url ? makeSubscription(storageKey, url) : null;
            },
            subscribe: async () => {
              const serial = localStorage.getItem('synthetic-push-serial') ?? '0';
              const url = `${endpoint}${new URL(scope).pathname}${serial}`;

              localStorage.setItem(storageKey, url);

              return makeSubscription(storageKey, url);
            },
          };
        },
      });
    },
    {
      initial: permission,
      endpoint: `https://fcm.googleapis.com/push/${randomUUID()}`,
      keys: { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') },
    },
  );
}

export async function waitForAppWorker(context: BrowserContext, url: string): Promise<Worker> {
  let worker: Worker | undefined;

  await expect
    .poll(() => {
      worker = context.serviceWorkers().find((candidate) => candidate.url() === url);

      return worker?.url();
    })
    .toBe(url);

  if (!worker) {
    throw new Error(`Playwright did not attach to ${url}`);
  }

  return worker;
}

export async function clickSystemNotification(worker: Worker, tag: string): Promise<void> {
  await worker.evaluate(async (notificationTag) => {
    const scope = globalThis as unknown as NotificationWorkerScope;
    const [notification] = await scope.registration.getNotifications({ tag: notificationTag });

    if (!notification) {
      throw new Error(`Expected a system notification tagged ${notificationTag}`);
    }

    const prototype = scope.WindowClient.prototype;
    const focus = prototype.focus;

    try {
      prototype.focus = async () => {
        throw new Error('Synthetic notification click has no browser activation');
      };
      const event = new scope.NotificationEvent('notificationclick', { notification });
      let completion: Promise<void> | undefined;

      // A synthetic event cannot extend the worker lifetime through native waitUntil().
      Object.defineProperty(event, 'waitUntil', {
        value: (work: Promise<void>) => {
          completion = work;
        },
      });
      scope.dispatchEvent(event);

      if (!completion) {
        throw new Error('Expected the notification click handler to call waitUntil()');
      }

      await completion;
    } finally {
      prototype.focus = focus;
    }
  }, tag);
}

export async function trackAppPush(cdp: CDPSession, workerScope: string) {
  const { origin } = new URL(workerScope);
  let registrationId = '';

  cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    const registration = registrations.find(({ scopeURL }) => scopeURL === workerScope);

    if (registration) {
      registrationId = registration.isDeleted ? '' : registration.registrationId;
    }
  });

  await cdp.send('ServiceWorker.enable');

  return {
    registrationId: () => registrationId,
    deliver: (data: string) => cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId, data }),
  };
}

export async function systemNotifications(worker: Worker) {
  return worker.evaluate(async () => {
    const scope = globalThis as unknown as NotificationWorkerScope;
    const notifications = await scope.registration.getNotifications();

    return notifications.map(({ title, body }) => ({ title, body }));
  });
}

export async function scopedWindowVisibility(worker: Worker) {
  return worker.evaluate(async () => {
    const { clients, registration } = globalThis as unknown as NotificationWorkerScope;
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });

    return windows
      .filter(({ url }) => url.startsWith(registration.scope))
      .map(({ visibilityState }) => visibilityState);
  });
}
