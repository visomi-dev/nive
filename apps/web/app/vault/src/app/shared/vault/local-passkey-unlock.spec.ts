import { VaultError, type WrappingContext } from '@visomi-stack/shared-db';
import { PrfUnlock } from '@visomi-stack/web-frontend-db';
import { afterEach, expect, it, vi } from 'vitest';

import { useSinglePrf } from '../passkey/combined-prf';

import { evaluateLocalPasskey } from './local-passkey-unlock';
import type { VaultSession } from './vault-session';

const binding: WrappingContext = {
  ownerId: '11111111-1111-4111-8111-111111111111',
  deviceId: '22222222-2222-4222-8222-222222222222',
  origin: 'https://synthetic.example.test',
  method: 'passkey-prf',
  methodId: 'AQ',
  use: 'personal',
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

function fixture() {
  const cancellation = new AbortController();
  const get = vi.fn();
  const view = {
    crypto,
    isSecureContext: true,
    location: new URL(binding.origin),
    navigator: { onLine: false, credentials: { get } },
  } as unknown as Window;

  Object.defineProperty(view, 'top', { value: view });
  const vault = {
    localUnlockLifetime: () => cancellation.signal,
    cancellation: () => cancellation.signal,
    localPasskeyPeers: vi.fn(async () => [{ ...binding, use: 'household' as const }]),
    lockExplicitly: vi.fn(),
  };

  return {
    vault,
    view,
    get,
    open: () =>
      evaluateLocalPasskey(vault as unknown as VaultSession, binding, view.location.hostname, {
        signal: cancellation.signal,
        view,
      }),
  };
}

afterEach(() => vi.restoreAllMocks());

it('uses the existing missing-output error and retries the same wrapper with just its own input', async () => {
  const f = fixture();
  const attempted: (string | undefined)[] = [];
  const unlock = { secret: vi.fn(), cancel: vi.fn() };

  vi.spyOn(PrfUnlock.prototype, 'forLocalDevice').mockImplementation(async (_context, _signal, otherUse) => {
    const requested = await otherUse();

    attempted.push(requested);

    if (attempted.length === 1) {
      throw new VaultError('unsupported-prf');
    }

    return { unlock, other: undefined };
  });

  await expect(f.open()).rejects.toHaveProperty('code', 'unsupported-prf');

  expect(useSinglePrf(f.view, binding)).toBe(true);
  expect(attempted).toEqual(['household']);

  const retry = await f.open();

  expect(attempted).toEqual(['household', undefined]);
  retry.cancel();
});

it('closes the local vault session when the browser cancels a prompt', async () => {
  const f = fixture();

  f.get.mockRejectedValue(new DOMException('Synthetic cancellation', 'NotAllowedError'));

  await expect(f.open()).rejects.toHaveProperty('code', 'cancelled');

  expect(f.vault.lockExplicitly).toHaveBeenCalledExactlyOnceWith(false);
});
