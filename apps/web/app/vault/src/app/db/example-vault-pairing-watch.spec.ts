import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchReconciliation } from '@nive/web-angular/shared/realtime/watch-reconciliation';

import { watchVaultPairing } from './example-vault-pairing-watch';

function pairingWindow() {
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const view = Object.assign(new EventTarget(), { document, setTimeout, clearTimeout }) as unknown as Window;

  return { view, document };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it('reads on a socket hint in the next tick even just after the previous read', async () => {
  const { view, document } = pairingWindow();
  const refresh = vi.fn(async () => undefined);
  const watch = watchVaultPairing(view, refresh, () => true);

  await vi.advanceTimersByTimeAsync(0);

  expect(refresh).toHaveBeenCalledOnce();

  watch.wake();
  watch.wake();
  document.dispatchEvent(new Event('visibilitychange'));

  await vi.advanceTimersByTimeAsync(1);

  expect(refresh).toHaveBeenCalledTimes(2);

  watch.stop();
});

it('reads exactly once more when several socket hints arrive during a read', async () => {
  const { view } = pairingWindow();
  const refresh = vi
    .fn<() => Promise<void>>()
    .mockImplementationOnce(() => new Promise((resolve) => view.setTimeout(resolve, 100)))
    .mockResolvedValue(undefined);
  const watch = watchVaultPairing(view, refresh, () => true);

  await vi.advanceTimersByTimeAsync(0);

  watch.wake();
  watch.wake();
  watch.wake();

  await vi.advanceTimersByTimeAsync(99);

  expect(refresh).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(2);

  expect(refresh).toHaveBeenCalledTimes(2);

  await vi.advanceTimersByTimeAsync(1_000);

  expect(refresh).toHaveBeenCalledTimes(2);

  watch.stop();
});

it('reads the first hint at once and shares one later read among the hints that follow it', async () => {
  const { view } = pairingWindow();
  const refresh = vi.fn(async () => undefined);
  const watch = watchVaultPairing(view, refresh, () => true, 3000);

  await vi.advanceTimersByTimeAsync(5000);

  expect(refresh).toHaveBeenCalledOnce();

  watch.wake();

  await vi.advanceTimersByTimeAsync(0);

  expect(refresh).toHaveBeenCalledTimes(2);

  watch.wake();

  await vi.advanceTimersByTimeAsync(1000);

  watch.wake();

  await vi.advanceTimersByTimeAsync(1999);

  expect(refresh).toHaveBeenCalledTimes(2);

  await vi.advanceTimersByTimeAsync(1);

  expect(refresh).toHaveBeenCalledTimes(3);

  await vi.advanceTimersByTimeAsync(29_999);

  expect(refresh).toHaveBeenCalledTimes(3);

  await vi.advanceTimersByTimeAsync(1);

  expect(refresh).toHaveBeenCalledTimes(4);

  watch.stop();
});

it('recovers a lost hint at 30 seconds while connected and polls at 10 seconds while disconnected', async () => {
  const { view } = pairingWindow();
  let serverRevision = 1;
  const reads: number[] = [];
  const refresh = vi.fn(async () => {
    reads.push(serverRevision);
  });
  const connected = vi.fn(() => true);
  const watch = watchVaultPairing(view, refresh, connected);

  await vi.advanceTimersByTimeAsync(0);

  serverRevision = 2;

  await vi.advanceTimersByTimeAsync(29_999);

  expect(reads).toEqual([1]);

  await vi.advanceTimersByTimeAsync(1);

  expect(reads).toEqual([1, 2]);

  connected.mockReturnValue(false);
  watch.wake();

  await vi.advanceTimersByTimeAsync(0);

  serverRevision = 3;

  await vi.advanceTimersByTimeAsync(9_999);

  expect(reads).toEqual([1, 2, 2]);

  await vi.advanceTimersByTimeAsync(1);

  expect(reads).toEqual([1, 2, 2, 3]);

  connected.mockReturnValue(true);
  watch.wake();

  await vi.advanceTimersByTimeAsync(0);

  expect(reads).toEqual([1, 2, 2, 3, 3]);

  watch.stop();
});

it('pauses reads on hidden pages and reconciles on visibility changes and page restores', async () => {
  const { view, document } = pairingWindow();
  const refresh = vi.fn(async () => undefined);
  const watch = watchVaultPairing(view, refresh, () => true);

  document.visibilityState = 'hidden';
  watch.wake();
  view.dispatchEvent(new Event('pageshow'));

  await vi.advanceTimersByTimeAsync(30_000);

  expect(refresh).not.toHaveBeenCalled();

  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));

  await vi.advanceTimersByTimeAsync(0);

  expect(refresh).toHaveBeenCalledOnce();

  view.dispatchEvent(new Event('pageshow'));

  await vi.advanceTimersByTimeAsync(0);

  expect(refresh).toHaveBeenCalledTimes(2);

  watch.wake();
  watch.stop();
  view.dispatchEvent(new Event('pageshow'));

  await vi.advanceTimersByTimeAsync(30_000);

  expect(refresh).toHaveBeenCalledTimes(2);
});

it('gives a new backup socket the first chance to wake the reader and falls back when it cannot connect', async () => {
  const { view } = pairingWindow();
  const refresh = vi.fn();
  const watch = watchReconciliation(view, refresh, () => false);

  await vi.advanceTimersByTimeAsync(9_999);

  expect(refresh).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);

  expect(refresh).toHaveBeenCalledOnce();

  watch.stop();
});
