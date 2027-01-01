import { APP_BASE_HREF } from '@angular/common';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, type TestRequest, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, inject, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Session } from '@nive/web-angular/auth/session/session';
import { DocumentWork } from '@nive/web-angular/shared/document-work';

import { PushDevice } from './push-device';
import { PushPreferences } from './push-preferences';

const api = '/api/notifications/push';
const enEndpoint = 'https://fcm.googleapis.com/synthetic-en';
const esEndpoint = 'https://fcm.googleapis.com/synthetic-es';
const publicKey = 'AQID';

@Component({ template: '' })
class PushHost {
  readonly preferences = inject(PushPreferences);
}

const restore: (() => void)[] = [];

function override(object: object, property: string, value: unknown): void {
  const previous = Object.getOwnPropertyDescriptor(object, property);

  Object.defineProperty(object, property, { configurable: true, value });
  restore.push(() => {
    if (previous) {
      Object.defineProperty(object, property, previous);
    } else {
      Reflect.deleteProperty(object, property);
    }
  });
}

afterEach(() => {
  TestBed.inject(HttpTestingController).verify();
  restore
    .splice(0)
    .reverse()
    .forEach((reset) => reset());
});

function subscription(endpoint: string) {
  return {
    endpoint,
    options: { applicationServerKey: null },
    unsubscribe: vi.fn().mockResolvedValue(true),
    toJSON: () => ({ endpoint, keys: { p256dh: 'synthetic-public', auth: 'synthetic-auth' } }),
  };
}

function setup(permission: NotificationPermission, local = false) {
  const en = subscription(enEndpoint);
  const es = subscription(esEndpoint);
  const flags = { permission };
  const notification = {
    get permission() {
      return flags.permission;
    },
    requestPermission: vi.fn(async () => {
      flags.permission = 'granted';

      return flags.permission;
    }),
  };
  const workers = new EventTarget();
  const enManager = {
    getSubscription: vi.fn().mockResolvedValue(local ? en : null),
    subscribe: vi.fn().mockResolvedValue(en),
  };
  const esManager = { getSubscription: vi.fn().mockResolvedValue(es) };
  const version = signal(1);
  const full = signal(true);
  const owner = signal({ id: 'synthetic-owner' });
  const cancel = new AbortController();

  Object.assign(workers, {
    getRegistration: async (address: string) => {
      const scope = new URL(address);
      const pushManager = scope.pathname.includes('/es/') ? esManager : enManager;

      return { scope: scope.href, active: { scriptURL: new URL('app-shell-worker.js', scope).href }, pushManager };
    },
  });

  override(window, 'Notification', notification);
  override(window, 'PushManager', class {});
  override(window.navigator, 'serviceWorker', workers);
  override(window.navigator, 'onLine', true);

  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: APP_BASE_HREF, useValue: '/app/en/' },
      {
        provide: Session,
        useValue: {
          full,
          user: owner,
          operationVersion: version,
          snapshot: () => ({ method: 'password' }),
          cancellation: () => cancel.signal,
        },
      },
      {
        provide: PushDevice,
        useValue: { binding: async () => ({ vaultDeviceId: 'synthetic-device', vaultProduct: 'synthetic-example' }) },
      },
    ],
  });
  const fixture = TestBed.createComponent(PushHost);
  const { preferences } = fixture.componentInstance;
  const http = TestBed.inject(HttpTestingController);

  fixture.detectChanges();

  return { preferences, http, en, es, enManager, esManager, notification, fixture };
}

it.each(['denied', 'default'] as const)(
  'opens preferences without a lookup when permission is %s',
  async (permission) => {
    const { preferences, http, enManager, esManager, notification, fixture } = setup(permission);

    await fixture.whenStable();

    http.expectNone(api);
    expect(preferences.visible()).toBe(false);

    const close = preferences.open();

    http.expectOne(api).flush({ publicKey, subscription: null });

    await vi.waitFor(() => {
      expect(preferences.visible()).toBe(true);
      expect(preferences.ready()).toBe(permission === 'default');
    });

    expect(enManager.getSubscription).not.toHaveBeenCalled();
    expect(esManager.getSubscription).not.toHaveBeenCalled();
    expect(notification.requestPermission).not.toHaveBeenCalled();

    close();
  },
);

it.each(['denied', 'default'] as const)('skips push lookup on logout when permission is %s', async (permission) => {
  const { preferences, en, es, enManager, esManager, fixture } = setup(permission, true);

  preferences.unsubscribeOnLogout();

  await fixture.whenStable();

  expect(enManager.getSubscription).not.toHaveBeenCalled();
  expect(esManager.getSubscription).not.toHaveBeenCalled();
  expect(en.unsubscribe).not.toHaveBeenCalled();
  expect(es.unsubscribe).not.toHaveBeenCalled();
});

it('looks up and removes subscriptions on logout when permission is granted', async () => {
  const { preferences, en, es, enManager, esManager, notification } = setup('default', true);

  // Permission can change before the next browser event updates the preference state.
  await notification.requestPermission();

  expect(preferences.unsubscribeOnLogout()).toBeUndefined();

  await vi.waitFor(() => {
    expect(en.unsubscribe).toHaveBeenCalledOnce();
    expect(es.unsubscribe).toHaveBeenCalledOnce();
  });

  expect(enManager.getSubscription).toHaveBeenCalledOnce();
  expect(esManager.getSubscription).toHaveBeenCalledOnce();
});

it('clears both leftover locale registrations without enrolling a new session', async () => {
  const { preferences, http, en, es, enManager } = setup('granted', true);

  http.expectOne({ method: 'GET', url: api }).flush({ publicKey, subscription: null });

  await vi.waitFor(() => expect(es.unsubscribe).toHaveBeenCalledOnce());

  expect(en.unsubscribe).toHaveBeenCalledOnce();
  expect(enManager.subscribe).not.toHaveBeenCalled();
  expect(preferences.on()).toBe(false);
  http.expectNone({ method: 'PUT', url: api });
});

it('migrates an enrollment from the other locale once and includes the Personal browser device', async () => {
  const { preferences, http, es, enManager } = setup('granted');

  http
    .expectOne({ method: 'GET', url: api })
    .flush({ publicKey, subscription: { endpoint: esEndpoint, locale: 'es' } });

  await vi.waitFor(() => expect(enManager.subscribe).toHaveBeenCalledOnce());

  let put: TestRequest | undefined;

  await vi.waitFor(() => {
    put = http.expectOne({ method: 'PUT', url: api });
  });

  expect(put!.request.body).toMatchObject({ endpoint: enEndpoint, locale: 'en', vaultDeviceId: 'synthetic-device' });
  expect(es.unsubscribe).not.toHaveBeenCalled();
  put!.flush(null, { status: 204, statusText: 'No Content' });

  await vi.waitFor(() => expect(es.unsubscribe).toHaveBeenCalledOnce());

  expect(preferences.on()).toBe(true);
  window.dispatchEvent(new Event('online'));
  http.expectNone(api);
});

it('keeps a matching subscription without a replacement or permission prompt', async () => {
  const { preferences, http, en, es, enManager, notification } = setup('granted', true);

  http.expectOne(api).flush({ publicKey, subscription: { endpoint: enEndpoint, locale: 'en' } });

  await vi.waitFor(() => expect(es.unsubscribe).toHaveBeenCalledOnce());

  expect(preferences.on()).toBe(true);
  expect(enManager.subscribe).not.toHaveBeenCalled();
  expect(en.unsubscribe).not.toHaveBeenCalled();
  expect(notification.requestPermission).not.toHaveBeenCalled();
  http.expectNone(api);
});

it('preloads the key in preferences and requests permission synchronously on enable', async () => {
  const { preferences, http, notification, fixture, en } = setup('default');
  const documentWork = TestBed.inject(DocumentWork);

  await fixture.whenStable();

  const close = preferences.open();

  http.expectOne(api).flush({ publicKey, subscription: null, paymentReminders: true });

  await vi.waitFor(() => expect(preferences.ready()).toBe(true));

  expect(notification.requestPermission).not.toHaveBeenCalled();

  const enabling = preferences.toggle(true);

  expect(notification.requestPermission).toHaveBeenCalledOnce();
  expect(documentWork.inProgress()).toBe(true);

  await vi.waitFor(() =>
    http.expectOne({ method: 'PUT', url: api }).flush(null, { status: 204, statusText: 'No Content' }),
  );

  await enabling;

  expect(preferences.on()).toBe(true);
  expect(preferences.paymentReminders()).toBe(true);
  expect(documentWork.inProgress()).toBe(false);

  const disabling = preferences.toggle(false);

  http.expectOne({ method: 'DELETE', url: api }).flush(null, { status: 204, statusText: 'No Content' });

  await disabling;

  expect(preferences.on()).toBe(false);
  expect(preferences.paymentReminders()).toBe(true);
  expect(en.unsubscribe).toHaveBeenCalledOnce();
  close();
});

it('keeps the reminder capability offline and refreshes it while another consumer remains open', async () => {
  const storage = { getItem: vi.fn().mockReturnValue(null), setItem: vi.fn() };

  override(window, 'sessionStorage', storage);

  const { preferences, http, fixture } = setup('default');

  await fixture.whenStable();

  const closePreferences = preferences.open();
  const closeReminder = preferences.open();

  http.expectOne(api).flush({ publicKey, subscription: null, paymentReminders: true });

  await vi.waitFor(() => expect(preferences.ready()).toBe(true));

  closePreferences();
  override(window.navigator, 'onLine', false);
  window.dispatchEvent(new Event('offline'));

  expect(preferences.connected()).toBe(false);
  expect(preferences.paymentReminders()).toBe(true);
  expect(storage.setItem).toHaveBeenCalledWith('nive:payment-reminders-available', 'on');
  http.expectNone(api);

  override(window.navigator, 'onLine', true);
  window.dispatchEvent(new Event('online'));
  http.expectOne(api).flush({ publicKey, subscription: null });

  await fixture.whenStable();

  expect(preferences.connected()).toBe(true);
  expect(preferences.paymentReminders()).toBe(false);
  expect(storage.setItem).toHaveBeenCalledWith('nive:payment-reminders-available', 'off');
  closeReminder();
});

it('hides unavailable configuration and offline status', async () => {
  const { preferences, http, fixture } = setup('default');

  await fixture.whenStable();

  const close = preferences.open();

  http.expectOne(api).flush({ publicKey: null, subscription: null });

  await fixture.whenStable();

  expect(preferences.visible()).toBe(false);
  close();

  await fixture.whenStable();

  await vi.waitFor(() => {
    preferences.open();
    http.expectOne(api).error(new ProgressEvent('error'));
  });

  await fixture.whenStable();

  expect(preferences.visible()).toBe(false);
});
