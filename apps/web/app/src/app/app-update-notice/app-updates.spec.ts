import { DOCUMENT } from '@angular/common';
import { Component, EnvironmentInjector, ErrorHandler, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NavigationError, Router } from '@angular/router';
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
  const navigation = new Subject<NavigationError>();
  const checkForUpdate = vi.fn<SwUpdate['checkForUpdate']>().mockResolvedValue(false);
  const serviceWorker = Object.assign<EventTarget, { controller: object | null }>(new EventTarget(), {
    controller: {},
  });
  const navigator = { onLine: true, serviceWorker };
  const now = vi.fn(() => 0);
  const reload = vi.fn();
  const sessionStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  };
  const setInterval = vi.fn<(callback: () => void, ms: number) => number>(() => 12);
  const view = Object.assign(new EventTarget(), {
    navigator,
    performance: { now },
    location: { reload },
    sessionStorage,
    setInterval,
    clearInterval: vi.fn(),
  });
  const document = Object.assign(new EventTarget(), { defaultView: view, visibilityState: 'visible' });
  const injector = createEnvironmentInjector(
    [
      AppUpdates,
      { provide: DOCUMENT, useValue: document },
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

it('keeps checks single-flight during repeated foreground events', async () => {
  const { checked, checkForUpdate, document, now, start, tick } = setup();
  let finish!: (updated: boolean) => void;
  const request = new Promise<boolean>((resolve) => (finish = resolve));

  checkForUpdate.mockReturnValueOnce(request);
  start();
  now.mockReturnValue(305_000);
  document.dispatchEvent(new Event('visibilitychange'));
  tick();

  expect(checkForUpdate).toHaveBeenCalledOnce();
  finish(false);

  await checked();

  tick();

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

it('uses one guarded recovery attempt for an unrecoverable worker or a missing lazy import', () => {
  const storage = new Map<string, string>();
  const first = setup(storage);

  first.start();
  first.unrecoverable.next({ type: 'UNRECOVERABLE_STATE', reason: 'synthetic' });
  expect(first.updates.available()).toBe(true);
  first.updates.reload(true);
  expect(first.reload).toHaveBeenCalledOnce();
  first.destroy();

  const second = setup(storage);

  second.start();
  second.navigation.next(new NavigationError(1, '/synthetic', new Error('ordinary route error')));
  expect(second.updates.available()).toBe(false);
  second.navigation.next(
    new NavigationError(2, '/synthetic', new TypeError('Failed to fetch dynamically imported module')),
  );

  expect(second.updates.available()).toBe(true);
  second.updates.reload(true);
  expect(second.reload).not.toHaveBeenCalled();
  second.updates.reload(false);
  expect(second.reload).toHaveBeenCalledOnce();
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
