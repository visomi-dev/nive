import { randomBytes, randomUUID } from 'node:crypto';

import type { BrowserContext, Page, Worker } from '@playwright/test';
import { generateVAPIDKeys } from 'web-push';

import { ensureAppWorkerControlsPage } from '../support/app-worker';

import { expect, isolatedPool, signup, surfacePath, test } from './support/fixtures';

const api = '/api/notifications/push';
const preferenceName = 'Notifications on this device';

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

// Chromium headless shell denies native notifications even after Playwright grants permission.
test.use({ channel: 'chromium', serviceWorkers: 'allow' });

async function fakePush(context: BrowserContext, permission: NotificationPermission) {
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

async function preferences(page: Page) {
  await page.goto(surfacePath('vault', '/en/menu/preferences'));

  await ensureAppWorkerControlsPage(page, 'en');

  return page.getByRole('switch', { name: preferenceName });
}

async function subscription(page: Page): Promise<{ endpoint: string; locale: string } | null> {
  const response = await page.request.get(api);

  expect(response.ok()).toBe(true);
  const status = await response.json();

  return status.subscription;
}

async function waitForAppWorker(context: BrowserContext, url: string): Promise<Worker> {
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

async function clickSystemNotification(worker: Worker, tag: string): Promise<void> {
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

test(
  'enables and disables push by gesture and repairs an expired local subscription',
  { tag: '@shell' },
  async ({ page, context }) => {
    await fakePush(context, 'default');

    await signup(page);

    const toggle = await preferences(page);

    await expect(toggle).toBeEnabled();

    await expect(toggle).not.toBeChecked();

    const initialPrompts = await page.evaluate(() => Number(localStorage.getItem('synthetic-push-prompts')));

    expect(initialPrompts).toBe(0);

    await toggle.click();

    await expect(toggle).toBeChecked();

    await expect(page.getByRole('button', { name: 'Send a test notification' })).toBeVisible();

    const prompts = await page.evaluate(() => Number(localStorage.getItem('synthetic-push-prompts')));

    expect(prompts).toBe(1);
    const first = await subscription(page);

    expect(first).toMatchObject({ locale: 'en' });

    await page.evaluate(() => {
      localStorage.removeItem('synthetic-push:/app/en/');
      localStorage.setItem('synthetic-push-serial', '1');
    });

    await page.reload();

    await expect(toggle).toBeChecked();

    const recovered = await subscription(page);

    expect(recovered?.endpoint).not.toBe(first?.endpoint);
    const promptsAfterReload = await page.evaluate(() => Number(localStorage.getItem('synthetic-push-prompts')));

    expect(promptsAfterReload).toBe(1);

    await toggle.click();

    await expect(toggle).not.toBeChecked();

    await expect(page.getByRole('button', { name: 'Send a test notification' })).toHaveCount(0);

    const disabled = await subscription(page);

    expect(disabled).toBeNull();

    await expect.poll(() => page.evaluate(() => localStorage.getItem('synthetic-push:/app/en/'))).toBeNull();
  },
);

test(
  'shows browser settings for blocked permission and installation steps on iPhone and iPad Safari',
  { tag: '@shell' },
  async ({ page, context }) => {
    await fakePush(context, 'denied');

    await signup(page);

    const toggle = await preferences(page);

    await expect(toggle).toBeDisabled();

    await expect(toggle).not.toBeChecked();

    await expect(page.getByText('Your browser blocked Nive notifications.', { exact: false })).toBeVisible();

    const prompts = await page.evaluate(() => Number(localStorage.getItem('synthetic-push-prompts')));

    expect(prompts).toBe(0);

    await page.addInitScript(() => {
      Object.defineProperty(window, 'PushManager', { configurable: true, value: undefined });
      const ipad = new URL(location.href).searchParams.has('synthetic-ipad');
      const device = ipad ? 'Macintosh; Intel Mac OS X 10_15' : 'iPhone; CPU iPhone OS 18_0 like Mac OS X';

      Object.defineProperties(navigator, {
        platform: { value: ipad ? 'MacIntel' : 'iPhone' },
        maxTouchPoints: { value: 5 },
        userAgent: { value: `Mozilla/5.0 (${device}) Version/18.0 Safari/605.1.15` },
      });
    });

    await page.reload();

    await expect(toggle).toHaveCount(0);

    await expect(page.getByText('Tap Share in Safari.', { exact: true })).toBeVisible();

    await expect(page.getByText('Choose Add to Home Screen.', { exact: true })).toBeVisible();

    await expect(page.getByText('You’ll need to sign in again the first time.', { exact: true })).toBeVisible();

    await page.goto(surfacePath('vault', '/en/menu/preferences?synthetic-ipad=1'));

    await expect(toggle).toHaveCount(0);

    await expect(page.getByText('Tap Share in Safari.', { exact: true })).toBeVisible();
  },
);

test(
  'clears a previous account’s local subscription and takes over when the next account opts in',
  { tag: '@shell' },
  async ({ page, context }) => {
    await fakePush(context, 'granted');

    const first = await signup(page);
    const toggle = await preferences(page);

    await toggle.click();

    await expect(toggle).toBeChecked();

    const previous = await subscription(page);

    // Simulate session loss while the browser still holds the same push endpoint.
    await context.clearCookies();

    const second = await signup(page);

    await preferences(page);

    await expect(toggle).toBeEnabled();

    await expect(toggle).not.toBeChecked();

    const before = await subscription(page);

    expect(before).toBeNull();

    await expect.poll(() => page.evaluate(() => localStorage.getItem('synthetic-push:/app/en/'))).toBeNull();

    await toggle.click();

    await expect(toggle).toBeChecked();

    const updated = await subscription(page);

    expect(updated).toEqual(previous);

    const db = await isolatedPool();

    try {
      const { rows } = await db.query(
        `SELECT email FROM notification_push_subscriptions
         JOIN auth_users ON auth_users.id = notification_push_subscriptions.user_id
         WHERE email = ANY($1::text[])`,
        [[first, second]],
      );

      expect(rows).toEqual([{ email: second }]);
    } finally {
      await db.end();
    }
  },
);

test(
  'opens push notices in the current document and falls back when the app cannot acknowledge',
  { tag: '@shell' },
  async ({ page, context }) => {
    await fakePush(context, 'granted');

    const publicPage = await context.newPage();
    const origin = new URL(surfacePath('site', '/')).origin;

    await context.grantPermissions(['notifications'], { origin });

    await publicPage.goto(surfacePath('site', '/en/'));

    // Keep CDP attached to a page outside the worker scope while app pages close.
    const cdp = await context.newCDPSession(publicPage);
    const workerScope = `${origin}/app/en/`;
    let registrationId = '';

    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      const registration = registrations.find(({ scopeURL }) => scopeURL === workerScope);

      if (registration) {
        registrationId = registration.isDeleted ? '' : registration.registrationId;
      }
    });

    await cdp.send('ServiceWorker.enable');

    await signup(page);

    const toggle = await preferences(page);

    await toggle.click();

    await expect(toggle).toBeChecked();

    await page.bringToFront();

    await expect.poll(() => registrationId).not.toBe('');

    const appWorker = () => waitForAppWorker(context, `${workerScope}app-shell-worker.js`);
    const job = randomUUID();
    const tag = `job-finished:${job}`;
    const deliver = () =>
      cdp.send('ServiceWorker.deliverPushMessage', {
        origin,
        registrationId,
        data: JSON.stringify({ v: 1, kind: 'job-finished', job }),
      });
    const systemNotifications = async () => {
      const worker = await appWorker();

      return worker.evaluate(async () => {
        const scope = globalThis as unknown as NotificationWorkerScope;
        const notifications = await scope.registration.getNotifications();

        return notifications.map(({ title, body }) => ({ title, body }));
      });
    };
    const scopedWindows = async () => {
      const worker = await appWorker();

      return worker.evaluate(async () => {
        const { clients, registration } = globalThis as unknown as NotificationWorkerScope;
        const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });

        return windows
          .filter(({ url }) => url.startsWith(registration.scope))
          .map(({ visibilityState }) => visibilityState);
      });
    };

    await expect.poll(scopedWindows).toEqual(['visible']);

    await deliver();

    const notice = page.locator('app-push-notice');
    const view = notice.getByRole('link', { name: 'View' });
    const text = 'Your assistant is done. Tap to see the result.';
    const target = `${origin}/app/en/assistant/jobs/${job}`;

    await expect(notice.getByText(text, { exact: true })).toHaveCount(1);

    await expect(view).toHaveAttribute('href', new URL(target).pathname);

    const foregroundNotifications = await systemNotifications();

    expect(foregroundNotifications).toEqual([]);

    await page.locator('html').evaluate((element) => element.setAttribute('data-push-document', 'foreground'));

    await view.click();

    await expect(page).toHaveURL(target);

    await expect(page.locator('html')).toHaveAttribute('data-push-document', 'foreground');

    await expect(notice.getByText(text, { exact: true })).toHaveCount(0);

    await page.close();

    await expect.poll(scopedWindows).toEqual([]);

    await deliver();

    await expect.poll(systemNotifications).toEqual([{ title: 'Nive', body: text }]);

    const reopened = await context.newPage();
    const reopenedToggle = await preferences(reopened);

    await expect(reopenedToggle).toBeChecked();

    await reopened.bringToFront();

    await expect.poll(scopedWindows).toEqual(['visible']);

    await reopened.locator('html').evaluate((element) => element.setAttribute('data-push-document', 'background'));

    const reopenedWorker = await appWorker();

    await clickSystemNotification(reopenedWorker, tag);

    await expect(reopened).toHaveURL(target);

    await expect(reopened.locator('html')).toHaveAttribute('data-push-document', 'background');

    await expect.poll(systemNotifications).toEqual([]);

    await reopened.close();

    await expect.poll(scopedWindows).toEqual([]);

    await deliver();

    await expect.poll(systemNotifications).toEqual([{ title: 'Nive', body: text }]);

    const unresponsive = await context.newPage();

    await unresponsive.addInitScript(() => {
      navigator.serviceWorker.addEventListener(
        'message',
        (event) => {
          if (event.data?.type === 'nive:open') {
            event.stopImmediatePropagation();
          }
        },
        { capture: true },
      );
    });

    const unresponsiveToggle = await preferences(unresponsive);

    await expect(unresponsiveToggle).toBeChecked();

    await unresponsive.locator('html').evaluate((element) => element.setAttribute('data-push-document', 'fallback'));

    const unresponsiveWorker = await appWorker();

    await clickSystemNotification(unresponsiveWorker, tag);

    await expect(unresponsive).toHaveURL(target);

    await expect(unresponsive.locator('html')).not.toHaveAttribute('data-push-document', 'fallback');

    await expect.poll(systemNotifications).toEqual([]);

    await cdp.detach();
  },
);
