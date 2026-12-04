import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { socket, receive } = vi.hoisted(() => {
  const handlers = new Map<string, (value?: unknown) => void>();
  const fakeSocket = {
    on: (event: string, handler: (value?: unknown) => void) => handlers.set(event, handler),
    connect: vi.fn(),
    disconnect: vi.fn(),
    removeAllListeners: () => handlers.clear(),
  };

  return { socket: fakeSocket, receive: (event: string, value?: unknown) => handlers.get(event)?.(value) };
});

vi.mock('socket.io-client', () => ({ io: () => socket }));

import { BrowserRealtimeSession } from './browser-realtime-session';

beforeEach(() => {
  vi.useFakeTimers();
  TestBed.configureTestingModule({ providers: [BrowserRealtimeSession] });
});

afterEach(() => {
  socket.removeAllListeners();
  vi.useRealTimers();
});

it('lets the backup socket join first and wakes immediately for its cursor and membership hints', async () => {
  const notify = vi.fn();
  const stop = TestBed.inject(BrowserRealtimeSession).watchVault(async () => ({}), notify);

  await vi.dynamicImportSettled();

  await vi.advanceTimersByTimeAsync(499);

  expect(notify).not.toHaveBeenCalled();

  receive('connect');

  await vi.advanceTimersByTimeAsync(1);

  expect(notify.mock.calls).toEqual([[0]]);

  receive('vault:changed', 5);
  receive('vault:changed', 4);

  await vi.advanceTimersByTimeAsync(1);

  expect(notify.mock.calls).toEqual([[0], [5]]);

  receive('vault:changed', 6);
  receive('vault:changed', 0);

  await vi.advanceTimersByTimeAsync(1);

  await vi.advanceTimersByTimeAsync(29_999);

  expect(notify.mock.calls).toEqual([[0], [5], [0], [0]]);

  stop();
});

it('leaves the first pull to the caller while delivering changes and reconnect hints', async () => {
  const notify = vi.fn();
  const stop = TestBed.inject(BrowserRealtimeSession).watchVault(async () => ({}), notify, {
    checkOnFirstConnection: false,
  });

  await vi.dynamicImportSettled();

  await vi.advanceTimersByTimeAsync(500);

  receive('connect');

  await vi.advanceTimersByTimeAsync(1);

  expect(notify).not.toHaveBeenCalled();

  receive('vault:changed', 5);

  await vi.advanceTimersByTimeAsync(1);

  expect(notify.mock.calls).toEqual([[5]]);

  receive('disconnect');
  receive('connect');

  await vi.advanceTimersByTimeAsync(1);

  expect(notify.mock.calls).toEqual([[5], [0]]);

  stop();
});

it('reads the opening backup when a blocked socket reports neither a connection nor an error', async () => {
  const notify = vi.fn();
  const stop = TestBed.inject(BrowserRealtimeSession).watchVault(async () => ({}), notify);

  await vi.dynamicImportSettled();

  await vi.advanceTimersByTimeAsync(499);

  expect(notify).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(2);

  expect(notify.mock.calls).toEqual([[0]]);

  await vi.advanceTimersByTimeAsync(9_998);

  expect(notify.mock.calls).toEqual([[0]]);

  await vi.advanceTimersByTimeAsync(2);

  expect(notify.mock.calls).toEqual([[0], [0]]);

  stop();
});

it('falls back on a failed backup socket and stops checking when the watch closes', async () => {
  const notify = vi.fn();
  const stop = TestBed.inject(BrowserRealtimeSession).watchVault(async () => ({}), notify);

  await vi.dynamicImportSettled();

  receive('connect_error');
  receive('connect_error');

  await vi.advanceTimersByTimeAsync(1);

  expect(notify.mock.calls).toEqual([[0]]);

  receive('connect_error');

  await vi.advanceTimersByTimeAsync(9_999);

  expect(notify.mock.calls).toEqual([[0], [0]]);

  stop();

  await vi.advanceTimersByTimeAsync(30_000);

  expect(notify.mock.calls).toEqual([[0], [0]]);
});
