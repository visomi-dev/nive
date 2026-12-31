import { DOCUMENT, Location } from '@angular/common';
import { Component, EnvironmentInjector, ErrorHandler, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NavigationEnd, NavigationError, Router } from '@angular/router';
import { SwUpdate, type UnrecoverableStateEvent, type VersionEvent } from '@angular/service-worker';
import { Subject } from 'rxjs';
import { afterEach, expect, it, vi } from 'vitest';

import { AppUpdates, UpdateBrowserErrors } from './app-updates';

@Component({ template: '' })
class Host {}

const ready = (hash: string): VersionEvent => ({
  type: 'VERSION_READY',
  currentVersion: { hash: 'old' },
  latestVersion: { hash },
});

const cleanups: (() => void)[] = [];

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
});

function setup(storage = new Map<string, string>()) {
  const versionUpdates = new Subject<VersionEvent>();
  const unrecoverable = new Subject<UnrecoverableStateEvent>();
  const navigation = new Subject<NavigationEnd | NavigationError>();
  const checkForUpdate = vi.fn<SwUpdate['checkForUpdate']>().mockResolvedValue(false);
  const serviceWorker = Object.assign<EventTarget, { controller: object | null }>(new EventTarget(), {
    controller: {},
  });
  const navigator = { onLine: true, serviceWorker };
  const now = vi.fn(() => 0);
  const reload = vi.fn();
  const assign = vi.fn();
  const replaceState = vi.fn();
  const sessionStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  };
  const setInterval = vi.fn<(callback: () => void, ms: number) => number>(() => 12);
  const view = Object.assign(new EventTarget(), {
    navigator,
    performance: { now },
    location: { origin: 'https://synthetic.test', pathname: '/app/es/home', search: '', hash: '', assign, reload },
    history: { state: {}, replaceState },
    sessionStorage,
    setInterval,
    clearInterval: vi.fn(),
    setTimeout: vi.fn<(callback: () => void, ms: number) => number>(() => 13),
    clearTimeout: vi.fn(),
  });
  const document = Object.assign(new EventTarget(), { defaultView: view, visibilityState: 'visible' });
  const injector = createEnvironmentInjector(
    [
      AppUpdates,
      { provide: DOCUMENT, useValue: document },
      { provide: Location, useValue: { prepareExternalUrl: (path: string) => `/app/es${path}` } },
      { provide: Router, useValue: { events: navigation } },
      { provide: SwUpdate, useValue: { isEnabled: true, checkForUpdate, versionUpdates, unrecoverable } },
    ],
    TestBed.inject(EnvironmentInjector),
  );
  const updates = injector.get(AppUpdates);
  const fixture = TestBed.createComponent(Host);

  cleanups.push(() => injector.destroy());

  return {
    updates,
    checkForUpdate,
    reload,
    assign,
    replaceState,
    serviceWorker,
    view,
    document,
    now,
    versionUpdates,
    unrecoverable,
    navigation,
    start: () => fixture.detectChanges(),
    tick: () => setInterval.mock.calls[0][0](),
    checked: async () => {
      await checkForUpdate.mock.results.at(-1)?.value.catch(() => undefined);
    },
    destroy: () => cleanups.pop()?.(),
  };
}

it('checks after first render, on foreground return and at a five-minute interval', async () => {
  const { checkForUpdate, checked, start, document, tick, view, now, destroy } = setup();

  expect(checkForUpdate).not.toHaveBeenCalled();
  start();
  expect(checkForUpdate).toHaveBeenCalledTimes(1);
  expect(view.setInterval).toHaveBeenCalledWith(expect.any(Function), 300_000);

  await checked();

  now.mockReturnValue(5_000);
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  tick();
  expect(checkForUpdate).toHaveBeenCalledTimes(1);
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  view.dispatchEvent(new Event('pageshow'));
  expect(checkForUpdate).toHaveBeenCalledTimes(2);

  await checked();

  now.mockReturnValue(305_000);
  tick();
  expect(checkForUpdate).toHaveBeenCalledTimes(3);
  destroy();
  expect(view.clearInterval).toHaveBeenCalledWith(12);
});

it('waits for a controller and silently skips offline and failed checks', async () => {
  const { checkForUpdate, serviceWorker, start, updates, view, now, versionUpdates } = setup();

  serviceWorker.controller = null;
  start();
  expect(checkForUpdate).not.toHaveBeenCalled();
  view.navigator.onLine = false;
  serviceWorker.controller = {};
  serviceWorker.dispatchEvent(new Event('controllerchange'));
  expect(checkForUpdate).not.toHaveBeenCalled();
  now.mockReturnValue(2_000);
  checkForUpdate.mockRejectedValueOnce(new Error('synthetic network error'));
  view.navigator.onLine = true;
  view.dispatchEvent(new Event('online'));
  expect(checkForUpdate).toHaveBeenCalledOnce();
  versionUpdates.next({ type: 'VERSION_INSTALLATION_FAILED', version: { hash: 'failed' }, error: 'synthetic' });

  await vi.waitFor(() => expect(updates.available()).toBe(false));
});

it('checks again after foreground return during an in-flight check', async () => {
  const { checked, checkForUpdate, document, now, start, tick } = setup();
  let finish!: (updated: boolean) => void;
  const request = new Promise<boolean>((resolve) => (finish = resolve));

  checkForUpdate.mockReturnValueOnce(request);
  start();
  now.mockReturnValue(500);
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  document.dispatchEvent(new Event('visibilitychange'));
  tick();

  expect(checkForUpdate).toHaveBeenCalledOnce();
  finish(false);

  await checked();

  expect(checkForUpdate).toHaveBeenCalledTimes(2);
});

it('checks on foreground return during the startup check cooldown', async () => {
  const { checked, checkForUpdate, document, now, start } = setup();

  start();

  await checked();

  now.mockReturnValue(500);
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));

  expect(checkForUpdate).toHaveBeenCalledTimes(2);
});

it('automatically reloads only once per version across document instances', () => {
  const storage = new Map<string, string>();
  const first = setup(storage);

  first.start();
  first.versionUpdates.next(ready('new'));
  first.updates.reload(true);
  first.updates.reload(true);
  expect(first.reload).toHaveBeenCalledOnce();
  first.destroy();

  const second = setup(storage);

  second.start();
  second.versionUpdates.next(ready('new'));
  second.updates.reload(true);
  expect(second.reload).not.toHaveBeenCalled();
  second.versionUpdates.next(ready('newer'));
  second.updates.reload(true);
  expect(second.reload).toHaveBeenCalledOnce();
});

it('offers manual recovery when the browser cannot persist the automatic reload guard', () => {
  const { start, updates, versionUpdates, reload, view } = setup();

  vi.spyOn(view.sessionStorage, 'setItem').mockImplementation(() => {
    throw new Error('storage unavailable');
  });

  start();
  versionUpdates.next(ready('new'));
  updates.reload(true);
  expect(reload).not.toHaveBeenCalled();
  updates.reload(false);
  expect(reload).toHaveBeenCalledOnce();
});

it('requires a manual reload for an unrecoverable worker', () => {
  const { start, updates, unrecoverable, reload } = setup();

  start();
  unrecoverable.next({ type: 'UNRECOVERABLE_STATE', reason: 'synthetic' });
  expect(updates.available()).toBe(true);
  updates.reload(true);
  expect(reload).not.toHaveBeenCalled();
  updates.reload(false);
  expect(reload).toHaveBeenCalledOnce();
});

it('offers recovery for a failed import and opens the failed localized route only on request', () => {
  const { start, updates, navigation, reload, assign } = setup();

  start();
  navigation.next(new NavigationError(1, '/synthetic', new Error('ordinary route error')));
  expect(updates.available()).toBe(false);
  navigation.next(
    new NavigationError(
      2,
      '/synthetic?mode=test#details',
      new TypeError('Failed to fetch dynamically imported module'),
    ),
  );

  expect(updates.available()).toBe(true);
  updates.reload(true);
  expect(reload).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
  updates.reload(false);
  expect(assign).toHaveBeenCalledExactlyOnceWith('https://synthetic.test/app/es/synthetic?mode=test#details');
});

it('reloads the document when retrying a different fragment on the same path', () => {
  const { start, updates, navigation, reload, assign, replaceState } = setup();

  start();
  navigation.next(new NavigationError(1, '/home#details', new TypeError('Importing a module script failed')));
  updates.reload(false);
  expect(assign).not.toHaveBeenCalled();
  expect(replaceState).toHaveBeenCalledExactlyOnceWith({}, '', 'https://synthetic.test/app/es/home#details');
  expect(reload).toHaveBeenCalledOnce();
});

it.each(['//elsewhere.test/synthetic', '/../../synthetic'])('reloads the current route for %s', (url) => {
  const { start, updates, navigation, reload, assign } = setup();

  start();
  navigation.next(new NavigationError(1, url, new TypeError('Error loading dynamically imported module')));
  updates.reload(false);
  expect(assign).not.toHaveBeenCalled();
  expect(reload).toHaveBeenCalledOnce();
});

it('forgets the failed route after the router successfully navigates somewhere else', () => {
  const { start, updates, navigation, reload, assign } = setup();

  start();
  navigation.next(new NavigationError(1, '/synthetic', new TypeError('Importing a module script failed')));
  navigation.next(new NavigationEnd(2, '/other', '/other'));
  updates.reload(false);
  expect(assign).not.toHaveBeenCalled();
  expect(reload).toHaveBeenCalledOnce();
});

it('ignores failed imports in a document being left', () => {
  const { start, updates, navigation, view } = setup();

  start();
  view.dispatchEvent(new Event('beforeunload'));
  navigation.next(new NavigationError(1, '/synthetic', new TypeError('Error loading dynamically imported module')));
  view.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  expect(updates.available()).toBe(false);
});

it('offers updates again when an announced departure does not happen', () => {
  const { start, updates, versionUpdates, view } = setup();

  start();
  versionUpdates.next(ready('new'));
  view.dispatchEvent(new Event('beforeunload'));
  expect(updates.available()).toBe(false);
  view.setTimeout.mock.calls[0][0]();
  expect(updates.available()).toBe(true);
});

it('can initialize the browser error handler before the update coordinator', () => {
  const inspect = vi.fn();
  const createUpdates = vi.fn(() => ({ inspect }));
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  TestBed.configureTestingModule({
    providers: [
      { provide: ErrorHandler, useClass: UpdateBrowserErrors },
      { provide: AppUpdates, useFactory: createUpdates },
    ],
  });

  try {
    const handler = TestBed.inject(ErrorHandler);
    const error = new TypeError('Importing a module script failed');

    expect(createUpdates).not.toHaveBeenCalled();
    handler.handleError(error);
    expect(inspect).toHaveBeenCalledExactlyOnceWith(error);
  } finally {
    log.mockRestore();
  }
});
