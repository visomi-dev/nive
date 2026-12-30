import { deviceCustodyContext, PrfUnlock, WebCryptoCipher } from '@visomi-stack/web-frontend-db';
import type { WrappingContext } from '@visomi-stack/shared-db';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';

import { broadcastVaultLock, watchVaultActivity } from '../vault/vault-auto-lock';

import {
  clearCombinedPrf,
  clearCombinedPrfForBinding,
  extendCombinedPrf,
  pendingCombinedCredential,
  retainCombinedPrf,
  takeCombinedPrf,
} from './combined-prf';

const owner = '11111111-1111-4111-8111-111111111111';
const device = '22222222-2222-4222-8222-222222222222';
const resource = '33333333-3333-4333-8333-333333333333';

async function setup() {
  vi.useFakeTimers();
  const view = Object.assign(new EventTarget(), {
    location: { origin: 'https://vault.example.test' },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  }) as unknown as Window;
  const personal = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(5), 'HKDF', false, ['deriveKey']);
  const household = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(6), 'HKDF', false, ['deriveKey']);
  const session = new AbortController();
  const operation = new AbortController();
  const binding: WrappingContext = {
    origin: view.location.origin,
    ownerId: owner,
    deviceId: device,
    methodId: 'AQ',
    method: 'passkey-prf',
    use: 'personal',
    key: {
      product: 'synthetic-example',
      domain: 'private-resources',
      scope: { kind: 'resource', tenantId: owner, groupId: null, resourceId: resource },
      generation: 1,
    },
  };

  const keys: Partial<Record<'personal' | 'household', CryptoKey>> = { personal, household };

  retainCombinedPrf(
    view,
    owner,
    binding.methodId,
    {
      keys,
      discard: () => {
        delete keys.personal;
        delete keys.household;
      },
      expiresAt: Date.now() + 5 * 60_000,
      personalUnavailable: false,
      householdUnavailable: false,
    },
    session.signal,
  );

  onTestFinished(() => clearCombinedPrf(view));

  return { view, session, operation, binding, home: { ...binding, use: 'household' as const }, personal, household };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('clears a retained key on the same owner’s cross-tab lock before either vault opens', async () => {
  const channels = new Map<TestChannel, string>();

  class TestChannel extends EventTarget {
    constructor(private readonly name: string) {
      super();
      channels.set(this, name);
    }

    postMessage(message: unknown): void {
      for (const [channel, name] of channels) {
        if (channel !== this && name === this.name) {
          channel.dispatchEvent(new MessageEvent('message', { data: message }));
        }
      }
    }

    close(): void {
      channels.delete(this);
    }
  }

  vi.stubGlobal('BroadcastChannel', TestChannel);

  const { view, binding } = await setup();

  try {
    broadcastVaultLock(resource);
    expect(pendingCombinedCredential(view, owner, 'household')).toBe(binding.methodId);

    broadcastVaultLock(owner);
    expect(pendingCombinedCredential(view, owner, 'personal')).toBeUndefined();
    expect(pendingCombinedCredential(view, owner, 'household')).toBeUndefined();
    expect(channels.size).toBe(0);
  } finally {
    clearCombinedPrf(view);
  }
});

it.each([
  { reason: 'navigation abort', aborted: true, retained: 'AQ' },
  { reason: 'browser prompt cancellation', aborted: false, retained: undefined },
])('handles $reason without treating navigation as an explicit cancellation', async ({ aborted, retained }) => {
  const { view, binding, operation } = await setup();
  const credentials = {
    get: async () => {
      if (aborted) {
        operation.abort();
      }

      throw new DOMException('Synthetic cancellation', 'NotAllowedError');
    },
  } as unknown as CredentialsContainer;
  const unlock = new PrfUnlock({
    origin: binding.origin,
    rpId: 'vault.example.test',
    credentials,
    crypto,
    onCancel: () => clearCombinedPrf(view),
  });

  try {
    await expect(unlock.forDevice(binding, operation.signal)).rejects.toMatchObject({ code: 'cancelled' });

    expect(pendingCombinedCredential(view, owner, 'household')).toBe(retained);
  } finally {
    clearCombinedPrf(view);
  }
});

it('consumes Personal and Household independently, only for their bound wrappers', async () => {
  const { view, operation, binding, home, personal, household } = await setup();
  const opening = takeCombinedPrf(view, binding, operation.signal)!;

  await expect(opening.secret(home)).rejects.toMatchObject({ code: 'stale-operation' });

  await expect(opening.secret(deviceCustodyContext(home))).rejects.toMatchObject({ code: 'stale-operation' });

  await expect(opening.secret(binding)).resolves.toBe(personal);

  await expect(opening.secret(deviceCustodyContext(binding))).resolves.toBe(personal);

  expect(takeCombinedPrf(view, binding, operation.signal)).toBeUndefined();

  const second = takeCombinedPrf(view, home, operation.signal)!;

  await expect(second.secret(home)).resolves.toBe(household);

  await expect(second.secret(deviceCustodyContext(home))).resolves.toBe(household);

  expect(takeCombinedPrf(view, home, operation.signal)).toBeUndefined();
});

it('binds each Household claim to its resource and generation', async () => {
  const { view, operation, home, household } = await setup();
  const other: WrappingContext = {
    ...home,
    deviceId: resource,
    key: { ...home.key, scope: { kind: 'resource', tenantId: device, groupId: null, resourceId: owner } },
  };
  const opening = takeCombinedPrf(view, home, operation.signal)!;

  await expect(opening.secret(other)).rejects.toMatchObject({ code: 'stale-operation' });

  await expect(opening.secret(deviceCustodyContext(other))).rejects.toMatchObject({ code: 'stale-operation' });

  await expect(opening.secret({ ...home, key: { ...home.key, generation: 2 } })).rejects.toMatchObject({
    code: 'stale-operation',
  });

  await expect(opening.secret(home)).resolves.toBe(household);

  opening.cancel();

  expect(takeCombinedPrf(view, other, operation.signal)).toBeUndefined();
});

it('cannot open a Household wrapper with the Personal output or reuse custody across vaults', async () => {
  const { home, binding, personal, household, view } = await setup();
  const cipher = new WebCryptoCipher(crypto);
  const raw = new Uint8Array(32).fill(8);
  const wrapped = await cipher.wrap(household, raw, home);

  await expect(cipher.unwrap(personal, home, wrapped)).rejects.toMatchObject({ code: 'integrity-failure' });

  await expect(cipher.unwrap(household, binding, wrapped)).rejects.toMatchObject({ code: 'context-mismatch' });

  await expect(cipher.unwrap(household, home, wrapped)).resolves.toEqual(raw);

  clearCombinedPrf(view);
});

it('cannot claim a local waiting output with a replaced wrapper, and clears it on rotation', async () => {
  const { view, operation, session, binding, household, home } = await setup();
  const keys = { household };
  const rotated = { ...home, key: { ...home.key, generation: 2 } };

  retainCombinedPrf(
    view,
    home.ownerId,
    home.methodId,
    {
      keys,
      discard: () => Reflect.deleteProperty(keys, 'household'),
      expiresAt: Date.now() + 300_000,
      personalUnavailable: false,
      householdUnavailable: false,
      bindings: [home],
      source: binding,
    },
    session.signal,
  );

  expect(takeCombinedPrf(view, rotated, operation.signal, true)).toBeUndefined();
  clearCombinedPrfForBinding(view, rotated);

  expect(takeCombinedPrf(view, home, operation.signal, true)).toBeUndefined();
  expect(keys.household).toBeUndefined();
});

it.each(['session', 'lock', 'pagehide', 'expiry', 'account', 'cancel'] as const)(
  'drops Household after %s even after it has been claimed',
  async (event) => {
    const { view, session, operation, home } = await setup();
    const unlock = takeCombinedPrf(view, home, operation.signal)!;
    const drop = {
      session: () => session.abort(),
      lock: () => clearCombinedPrf(view),
      pagehide: () => view.dispatchEvent(new Event('pagehide')),
      expiry: () => vi.advanceTimersByTime(5 * 60_000),
      account: () => pendingCombinedCredential(view, resource, 'household'),
      cancel: () => operation.abort(),
    };

    drop[event]();

    expect(pendingCombinedCredential(view, owner, 'household')).toBeUndefined();

    await expect(unlock.secret(home)).rejects.toMatchObject({ code: 'stale-operation' });

    clearCombinedPrf(view);
  },
);

it('retains the second key past the sign-in deadline only while trusted activity keeps the vault open', async () => {
  const { view, binding, operation, home, household } = await setup();
  const document = Object.assign(new EventTarget(), { defaultView: view, visibilityState: 'visible' });
  const subscribe = vi.spyOn(document, 'addEventListener');
  const lock = vi.fn(() => clearCombinedPrf(view));
  const activity = watchVaultActivity(document as unknown as Document, lock);

  try {
    extendCombinedPrf(view, binding.ownerId, () => !activity.expired());
    vi.advanceTimersByTime(4 * 60_000);
    const listener = subscribe.mock.calls.find(([event]) => event === 'keydown')?.[1] as EventListener;

    listener({ isTrusted: true } as Event);
    vi.advanceTimersByTime(2 * 60_000);
    expect(lock).not.toHaveBeenCalled();

    const claimed = takeCombinedPrf(view, home, operation.signal);

    await expect(claimed?.secret(home)).resolves.toBe(household);

    vi.advanceTimersByTime(3 * 60_000);
    expect(lock).toHaveBeenCalledOnce();

    await expect(claimed?.secret(deviceCustodyContext(home))).rejects.toHaveProperty('code', 'stale-operation');
  } finally {
    activity.stop();
  }
});
