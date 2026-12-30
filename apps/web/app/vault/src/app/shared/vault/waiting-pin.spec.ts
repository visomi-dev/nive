import { createPinMethodId, deviceCustodyContext, PinUnlock, WebCryptoCipher } from '@visomi-stack/web-frontend-db';
import type { WrappingContext } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { claimedPinUnlock, deriveWaitingPin } from './waiting-pin';

const binding: WrappingContext = {
  ownerId: '11111111-1111-4111-8111-111111111111',
  deviceId: '22222222-2222-4222-8222-222222222222',
  origin: 'https://synthetic.example.test',
  method: 'pin-argon2id',
  methodId: 'A'.repeat(43),
  key: {
    product: 'synthetic-example',
    domain: 'private-resources',
    scope: {
      kind: 'resource',
      tenantId: '11111111-1111-4111-8111-111111111111',
      resourceId: '33333333-3333-4333-8333-333333333333',
      groupId: null,
    },
    generation: 1,
  },
};

it('opens both existing PIN wrappers with the same non-extractable root, using the peer salt', async () => {
  const pin = new TextEncoder().encode('123456');
  const closed = new AbortController();
  const cipher = new WebCryptoCipher(crypto);
  const wrapped = new Uint8Array(32).fill(2);
  const original = new PinUnlock(async () => Uint8Array.from(pin));
  const context = { ...binding, methodId: createPinMethodId(crypto) };
  const custody = deviceCustodyContext(context);
  const bytes = await original.secret(context);

  try {
    const resourceWrapper = await cipher.wrap(bytes, wrapped, context);
    const custodyWrapper = await cipher.wrap(bytes, wrapped, custody);
    const root = await deriveWaitingPin(crypto, context, pin, closed.signal);
    const unlock = claimedPinUnlock(context, root, closed.signal);

    expect(root.extractable).toBe(false);
    expect(pin.every((value) => value === 0)).toBe(true);

    const resourceSecret = await unlock.secret(context);
    const custodySecret = await unlock.secret(custody);

    await expect(cipher.unwrap(resourceSecret, context, resourceWrapper)).resolves.toEqual(wrapped);

    await expect(cipher.unwrap(custodySecret, custody, custodyWrapper)).resolves.toEqual(wrapped);

    await expect(unlock.secret(binding)).rejects.toMatchObject({ code: 'stale-operation' });

    closed.abort();

    await expect(unlock.secret(context)).rejects.toMatchObject({ code: 'stale-operation' });
  } finally {
    original.cancel();
    bytes.fill(0);
    pin.fill(0);
  }
}, 15_000);

it('erases the PIN and retains no root if the view leaves during derivation', async () => {
  const pin = new TextEncoder().encode('123456');
  const leave = new AbortController();
  const derived = new Uint8Array(32).fill(9);
  const secret = vi.spyOn(PinUnlock.prototype, 'secret').mockImplementation(async () => {
    leave.abort();

    return derived;
  });

  try {
    await expect(deriveWaitingPin(crypto, binding, pin, leave.signal)).rejects.toBeDefined();

    expect(secret).toHaveBeenCalledExactlyOnceWith(binding);
    expect(pin.every((value) => value === 0)).toBe(true);
    expect(derived.every((value) => value === 0)).toBe(true);
  } finally {
    secret.mockRestore();
  }
});
