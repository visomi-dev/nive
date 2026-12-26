import { readFileSync } from 'node:fs';

import { argon2id } from 'hash-wasm';
import { expect, it, vi } from 'vitest';
import type { WrappingContext } from '@visomi-stack/shared-db';

import { PinUnlock, pinMethod } from '../src/lib/vault/pin';

vi.mock('hash-wasm', () => ({ argon2id: vi.fn() }));

const loadVector = JSON.parse(
  readFileSync(new URL('../../../../shared/db/fixtures/crypto-v1.json', import.meta.url), 'utf8'),
) as { wrapped: { context: WrappingContext } };
const loadPinVector = JSON.parse(
  readFileSync(new URL('../../../../shared/db/fixtures/pin-v1.json', import.meta.url), 'utf8'),
) as { pin: string; methodId: string };
const derivationBinding = {
  ...loadVector.wrapped.context,
  method: pinMethod,
  use: undefined,
  methodId: loadPinVector.methodId,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

it('serializes concurrent PIN derivations across instances and wipes temporary buffers', async () => {
  const derive = vi.mocked(argon2id);
  const firstPin = new TextEncoder().encode(loadPinVector.pin);
  const secondPin = new TextEncoder().encode('123456');
  const firstHash = new Uint8Array(32).fill(1);
  const secondHash = new Uint8Array(32).fill(2);
  const started = deferred<void>();
  const release = deferred<Uint8Array>();

  derive
    .mockReset()
    .mockImplementationOnce(() => {
      started.resolve();

      return release.promise;
    })
    .mockResolvedValueOnce(secondHash);

  const first = new PinUnlock(async () => firstPin);
  const second = new PinUnlock(async () => secondPin);
  const results = Promise.allSettled([first.secret(derivationBinding), second.secret(derivationBinding)]);

  await started.promise;

  try {
    expect(derive).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve(firstHash);
  }

  const outcomes = await results;

  expect(outcomes).toEqual([
    { status: 'fulfilled', value: new Uint8Array(32).fill(1) },
    { status: 'fulfilled', value: new Uint8Array(32).fill(2) },
  ]);
  const cached = await first.secret(derivationBinding);

  expect(cached).toEqual(new Uint8Array(32).fill(1));

  await expect(first.secret({ ...derivationBinding, deviceId: crypto.randomUUID() })).rejects.toMatchObject({
    code: 'unavailable',
  });

  expect(derive).toHaveBeenCalledTimes(2);
  for (const buffer of [firstPin, secondPin, firstHash, secondHash]) {
    expect(buffer).toEqual(new Uint8Array(buffer.length));
  }
  first.cancel();
  second.cancel();
});

it('cancels a queued PIN derivation and skips it before running the next one', async () => {
  const derive = vi.mocked(argon2id);
  const started = deferred<void>();
  const release = deferred<Uint8Array>();
  const firstHash = new Uint8Array(32).fill(1);
  const nextHash = new Uint8Array(32).fill(2);
  const queuedPin = new TextEncoder().encode('123456');
  const nextPin = new TextEncoder().encode(loadPinVector.pin);

  derive
    .mockReset()
    .mockImplementationOnce(() => {
      started.resolve();

      return release.promise;
    })
    .mockResolvedValueOnce(nextHash);

  const first = new PinUnlock(async () => new TextEncoder().encode(loadPinVector.pin));
  const queued = new PinUnlock(async () => queuedPin);
  const next = new PinUnlock(async () => nextPin);
  const running = first.secret(derivationBinding);

  await started.promise;

  const pending = Promise.allSettled([queued.secret(derivationBinding)]);
  const results = Promise.allSettled([running, next.secret(derivationBinding)]);

  try {
    // Let both supplied PINs reach the queue before cancelling the middle entry.
    await Promise.resolve();

    queued.cancel();

    await vi.waitFor(() => expect(queuedPin).toEqual(new Uint8Array(queuedPin.length)));

    const cancelled = await pending;

    expect(cancelled).toMatchObject([{ status: 'rejected', reason: { code: 'cancelled' } }]);
    expect(derive).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve(firstHash);
  }

  const outcomes = await results;

  expect(outcomes).toEqual([
    { status: 'fulfilled', value: new Uint8Array(32).fill(1) },
    { status: 'fulfilled', value: new Uint8Array(32).fill(2) },
  ]);
  expect(derive).toHaveBeenCalledTimes(2);
  expect(derive.mock.calls[1][0].password).toBe(nextPin);
  expect(nextPin).toEqual(new Uint8Array(nextPin.length));
  expect(nextHash).toEqual(new Uint8Array(nextHash.length));
  first.cancel();
  next.cancel();
});
