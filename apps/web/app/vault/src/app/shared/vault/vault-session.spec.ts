/* eslint-disable max-lines -- Session lifetime tests share the browser custody fixture. */
import { IndexedDbVaultStorage } from '@visomi-stack/web-frontend-db/storage';
import { DOCUMENT } from '@angular/common';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { BrowserVault, DeviceCustody, PinUnlock, PrfUnlock, WebCryptoCipher } from '@visomi-stack/web-frontend-db';
import { VaultError, type WrappingContext } from '@visomi-stack/shared-db';
import { Session } from '@nive/web-angular/auth/session/session';
import { onTestFinished } from 'vitest';

import { clearCombinedPrf, pendingCombinedCredential, retainCombinedPrf } from '../passkey/combined-prf';

import { VaultSession } from './vault-session';
import { broadcastVaultLock } from './vault-auto-lock';

const binding: WrappingContext = {
  key: {
    product: 'synthetic-example',
    domain: 'private-resources',
    scope: { kind: 'tenant', tenantId: '11111111-1111-4111-8111-111111111111' },
    generation: 1,
  },
  ownerId: '22222222-2222-4222-8222-222222222222',
  deviceId: '33333333-3333-4333-8333-333333333333',
  method: 'passkey-prf',
  use: 'personal' as const,
  methodId: 'AQ',
  origin: 'https://synthetic.example.test',
};
const context = {
  key: binding.key,
  target: binding.key.scope,
  objectId: '44444444-4444-4444-8444-444444444444',
  schemaVersion: 1,
  revision: 1,
  kind: 'record' as const,
  previousCheckpoint: null,
};

const peerPrimary: WrappingContext = {
  ...binding,
  use: 'household',
  key: { ...binding.key, scope: { kind: 'tenant', tenantId: context.objectId } },
};

const peerPin: WrappingContext = { ...peerPrimary, method: 'pin-argon2id', use: undefined, methodId: 'A'.repeat(43) };

function fixture(browser = true, crypto?: Crypto) {
  const openCipher = vi
    .spyOn(WebCryptoCipher.prototype, 'open')
    .mockImplementation(async () => new TextEncoder().encode('Synthetic private view'));

  vi.spyOn(WebCryptoCipher.prototype, 'unwrap').mockResolvedValue(new Uint8Array(32));
  vi.spyOn(WebCryptoCipher.prototype, 'importDataKey').mockResolvedValue({} as CryptoKey);
  vi.spyOn(PrfUnlock.prototype, 'secret').mockImplementation(async () => new Uint8Array(32));
  const close = vi.spyOn(BrowserVault.prototype, 'close');
  const currentKey = vi.fn(async () => ({ context: binding }));
  const openStorage = vi.spyOn(IndexedDbVaultStorage, 'open').mockResolvedValue({
    getKey: vi.fn(async () => ({ context: binding })),
    getCurrentKey: currentKey,
    getUnit: vi.fn(async () => ({})),
    close: vi.fn(),
  } as unknown as IndexedDbVaultStorage);
  const user = signal({ id: binding.ownerId });
  const full = signal(true);
  const version = signal(0);
  const cancellation = new AbortController();

  const view = {
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    location: { origin: binding.origin, hostname: 'synthetic.example.test' },
    indexedDB: {},
    isSecureContext: true,
    navigator: { credentials: {} },
    crypto: crypto ?? { subtle: {}, getRandomValues: vi.fn() },
    get top() {
      return this;
    },
  };

  TestBed.configureTestingModule({
    providers: [
      {
        provide: Session,
        useValue: { user, full, operationVersion: version, cancellation: () => cancellation.signal },
      },
      {
        provide: DOCUMENT,
        useValue: {
          addEventListener: document.addEventListener.bind(document),
          defaultView: browser ? view : null,
        },
      },
    ],
  });
  const vault = TestBed.inject(VaultSession);

  TestBed.tick();

  return { vault, user, full, version, cancellation, openCipher, close, openStorage, currentKey, view };
}

describe('vault account lifecycle', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['idle', 'explicit lock', 'second tab', 'sign-out', 'account switch', 'pagehide'] as const)(
    'closes both browser scopes and the waiting output on %s',
    async (event) => {
      vi.useFakeTimers();
      const { vault, user, version, cancellation, view } = fixture();
      const household: WrappingContext = {
        ...binding,
        use: 'household',
        key: { ...binding.key, scope: { kind: 'tenant', tenantId: context.objectId } },
      };
      const keys = { household: {} as CryptoKey };
      const browser = view as unknown as Window;

      try {
        await vault.connect(binding, 'synthetic.example.test');

        await vault.connect(household, 'synthetic.example.test');

        retainCombinedPrf(
          browser,
          binding.ownerId,
          binding.methodId,
          {
            keys,
            discard: () => Reflect.deleteProperty(keys, 'household'),
            expiresAt: Date.now() + 300_000,
            personalUnavailable: false,
            householdUnavailable: false,
          },
          cancellation.signal,
        );

        TestBed.tick();
        expect(vault.isOpen(binding)).toBe(true);
        expect(vault.isOpen(household)).toBe(true);

        if (event === 'second tab') {
          broadcastVaultLock(binding.ownerId);

          await vi.waitFor(() => expect(vault.isOpen(binding)).toBe(false));
        } else if (event === 'idle') {
          vi.advanceTimersByTime(300_000);
        } else if (event === 'explicit lock') {
          vault.lockExplicitly();
        } else if (event === 'sign-out') {
          cancellation.abort();
        } else if (event === 'account switch') {
          user.set({ id: context.objectId });
          version.set(1);
        } else {
          document.defaultView?.dispatchEvent(new Event('pagehide'));
        }

        TestBed.tick();
        expect(vault.isOpen(binding)).toBe(false);
        expect(vault.isOpen(household)).toBe(false);
        expect(keys.household).toBeUndefined();
      } finally {
        clearCombinedPrf(browser);
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { action: 'explicit lock', remaining: undefined },
    { action: 'vault disposal', remaining: 'AQ' },
  ])('distinguishes $action with only a retained sign-in key', ({ action, remaining }) => {
    const { view: environment, vault, cancellation } = fixture();
    const view = environment as unknown as Window;
    const keys = { household: {} as CryptoKey };
    const evaluation = {
      keys,
      discard: () => Reflect.deleteProperty(keys, 'household'),
      expiresAt: Date.now() + 60_000,
      personalUnavailable: false,
      householdUnavailable: false,
    };

    retainCombinedPrf(view, binding.ownerId, binding.methodId, evaluation, cancellation.signal);

    try {
      expect(pendingCombinedCredential(view, binding.ownerId, 'household')).toBe(binding.methodId);

      if (action === 'explicit lock') {
        vault.lockExplicitly();
      } else {
        TestBed.resetTestingModule();
      }

      expect(pendingCombinedCredential(view, binding.ownerId, 'household')).toBe(remaining);
    } finally {
      clearCombinedPrf(view);
    }
  });

  it('selects active local bindings through the current-generation guard and preserves rollback rejection', async () => {
    const f = fixture();
    const current = await f.vault.localBinding(binding.key);

    expect(current).toEqual(binding);
    expect(f.currentKey).toHaveBeenCalledWith(binding.ownerId, binding.key);
    f.currentKey.mockRejectedValueOnce(new VaultError('corrupt'));

    await expect(f.vault.localBinding(binding.key)).rejects.toMatchObject({ code: 'corrupt' });
  });

  it.each(['primary', 'alternate', 'different credential', 'no Household'] as const)(
    'finds the other passkey use only with a matching local wrapper (%s)',
    async (scenario) => {
      const { vault } = fixture();
      const household: WrappingContext = {
        ...binding,
        use: 'household',
        methodId: scenario === 'different credential' ? 'Ag' : binding.methodId,
        key: { ...binding.key, scope: { kind: 'tenant', tenantId: context.objectId } },
      };
      const local: WrappingContext =
        scenario === 'alternate'
          ? { ...household, method: 'pin-argon2id', methodId: 'A'.repeat(43), use: undefined }
          : household;

      vi.spyOn(vault, 'localPeerBindings').mockResolvedValue(scenario === 'no Household' ? [] : [local]);
      const alternate = vi.spyOn(vault, 'localAlternate').mockResolvedValue(household);

      await expect(vault.localPasskeyPeers(binding)).resolves.toEqual(
        scenario === 'different credential' || scenario === 'no Household' ? [] : [household],
      );

      expect(alternate).toHaveBeenCalledTimes(scenario === 'alternate' ? 1 : 0);
    },
  );

  it('keeps cloud login locked, unlocks only explicitly and clears on synchronous cancellation', async () => {
    const f = fixture();

    expect(f.vault.state()).toBe('locked');
    expect(f.openStorage).not.toHaveBeenCalled();

    await f.vault.connect(binding, 'synthetic.example.test');

    await f.vault.read(context);

    expect(f.vault.plaintext()).toBe('Synthetic private view');
    f.cancellation.abort();
    expect(f.vault.plaintext()).toBe('');
    expect(f.vault.state()).toBe('locked');
    expect(f.close).toHaveBeenCalled();
  });

  it('hides old plaintext immediately on an account/version change, before effects run', async () => {
    const f = fixture();

    await f.vault.connect(binding, 'synthetic.example.test');

    await f.vault.read(context);

    f.version.set(1);
    f.user.set({ id: '55555555-5555-4555-8555-555555555555' });
    expect(f.vault.plaintext()).toBe('');
    expect(f.vault.ready()).toBe(false);

    await expect(f.vault.read(context)).rejects.toMatchObject({ code: 'locked' });

    TestBed.tick();
    expect(f.close).toHaveBeenCalled();
  });

  it('rejects and wipes a delayed plaintext result after logout', async () => {
    const f = fixture();

    await f.vault.connect(binding, 'synthetic.example.test');

    const clear = new TextEncoder().encode('Synthetic delayed plaintext');
    let complete: (value: Uint8Array<ArrayBuffer>) => void = noop;

    f.openCipher.mockImplementation(
      () =>
        new Promise<Uint8Array<ArrayBuffer>>((resolve) => {
          complete = resolve;
        }),
    );
    const reading = f.vault.read(context);

    await vi.waitFor(() => expect(f.openCipher).toHaveBeenCalled());

    f.cancellation.abort();
    complete(clear);

    await expect(reading).rejects.toMatchObject({ code: 'stale-operation' });

    expect(clear.every((value) => value === 0)).toBe(true);
    expect(f.vault.plaintext()).toBe('');
  });

  it('does not open client storage or decrypt during SSR, origin mismatch or a different account', async () => {
    const f = fixture(false);

    await expect(f.vault.connect(binding, 'synthetic.example.test')).rejects.toMatchObject({ code: 'unavailable' });

    expect(f.openStorage).not.toHaveBeenCalled();
    f.full.set(false);

    await expect(f.vault.connect(binding, 'synthetic.example.test')).rejects.toMatchObject({ code: 'locked' });
  });
});

describe('PIN preparation and retained sign-in lifetime', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { beforeClose: 0, afterClose: 20_000, remaining: 'AQ' },
    { beforeClose: 0, afterClose: 80_000, remaining: undefined },
    { beforeClose: 70_000, afterClose: 0, remaining: undefined },
  ])('honors the original deadline when the last scope closes ($beforeClose, $afterClose)', async (test) => {
    vi.useFakeTimers();
    const { vault, cancellation, view } = fixture();
    const browser = view as unknown as Window;
    const keys = { household: {} as CryptoKey };

    retainCombinedPrf(
      browser,
      binding.ownerId,
      binding.methodId,
      {
        keys,
        discard: () => Reflect.deleteProperty(keys, 'household'),
        expiresAt: Date.now() + 300_000,
        personalUnavailable: false,
        householdUnavailable: false,
      },
      cancellation.signal,
    );

    try {
      vi.advanceTimersByTime(240_000);

      await vault.connect(binding, 'synthetic.example.test');

      TestBed.tick();
      vi.advanceTimersByTime(test.beforeClose);
      expect(pendingCombinedCredential(browser, binding.ownerId, 'household')).toBe('AQ');
      vault.lockContext(binding);
      vi.advanceTimersByTime(test.afterClose);

      expect(Boolean(keys.household)).toBe(Boolean(test.remaining));

      await vault.connect(binding, 'synthetic.example.test');

      TestBed.tick();
      expect(pendingCombinedCredential(browser, binding.ownerId, 'household')).toBe(test.remaining);
    } finally {
      vault.lock(false);
      vi.useRealTimers();
    }
  });

  it.each([
    'idle',
    'explicit lock',
    'second tab',
    'sign-out',
    'account switch',
    'pagehide',
    'source only',
    'replacement',
  ] as const)('erases a PIN copy in the middle of derivation on %s', async (event) => {
    vi.useFakeTimers();

    const f = await pinPreparation();
    const { vault, derive, first, finish, copy, peer } = f;

    try {
      await vi.waitFor(() => expect(derive).toHaveBeenCalledOnce());

      expect(derive).toHaveBeenCalledWith(peerPin);
      const [lifetime] = peer.mock.calls[0];

      if (event === 'second tab') {
        broadcastVaultLock(binding.ownerId);

        await vi.waitFor(() => expect(lifetime.aborted).toBe(true));
      } else if (event === 'idle') {
        vi.advanceTimersByTime(300_000);
      } else if (event === 'explicit lock') {
        vault.lockExplicitly();
      } else if (event === 'sign-out') {
        f.cancellation.abort();
      } else if (event === 'account switch') {
        f.user.set({ id: context.objectId });
        f.version.set(1);
      } else if (event === 'pagehide') {
        document.defaultView?.dispatchEvent(new Event('pagehide'));
      } else if (event === 'source only') {
        await vault.connect(peerPrimary, 'synthetic.example.test');

        await vault.device(peerPrimary, 'synthetic.example.test');

        vault.lockContext(binding);
        expect(vault.canResume(peerPrimary)).toBe(true);
      } else {
        vault.prepareWaitingPin(binding, new TextEncoder().encode('123456'), async () => peerPrimary.key);
      }

      TestBed.tick();
      expect(lifetime.aborted).toBe(true);
      expect(copy.every((byte) => byte === 0)).toBe(true);
      finish();

      await first;

      expect(vault.hasWaitingPin(peerPin)).toBe(false);
    } finally {
      finish();
      vault.lock(false);
      vi.useRealTimers();
    }
  });

  it('preserves the preparation across view release but retains zero keys for a manually opened peer', async () => {
    const { vault, derive, first, finish, peer, importKey } = await pinPreparation();

    onTestFinished(finish);

    await vi.waitFor(() => expect(derive).toHaveBeenCalledOnce());

    const [lifetime] = peer.mock.calls[0];

    vault.release();
    expect(lifetime.aborted).toBe(false);

    await vault.connect(peerPrimary, 'synthetic.example.test');

    await vault.device(peerPrimary, 'synthetic.example.test');

    finish();

    await first;

    expect(importKey).toHaveBeenCalledOnce();
    expect(vault.hasWaitingPin(peerPin)).toBe(false);
  });
});

async function pinPreparation() {
  const importKey = vi.fn(async () => ({}) as CryptoKey);
  const f = fixture(true, { subtle: { importKey }, getRandomValues: vi.fn() } as unknown as Crypto);

  vi.spyOn(DeviceCustody.prototype, 'unlock').mockResolvedValue(undefined);
  vi.spyOn(DeviceCustody.prototype, 'ready', 'get').mockReturnValue(true);
  vi.spyOn(f.vault, 'localPeerBindings').mockResolvedValue([peerPrimary]);
  vi.spyOn(f.vault, 'localLatestBinding').mockResolvedValue(peerPrimary);
  vi.spyOn(f.vault, 'localAlternate').mockResolvedValue(peerPin);
  let finish!: () => void;
  const derivation = new Promise<Uint8Array>((resolve) => {
    finish = () => resolve(new Uint8Array(32));
  });
  const derive = vi.spyOn(PinUnlock.prototype, 'secret').mockReturnValue(derivation);

  await f.vault.connect(binding, 'synthetic.example.test');

  await f.vault.device(binding, 'synthetic.example.test');

  TestBed.tick();
  const original = new TextEncoder().encode('123456');
  const peer = vi.fn(async (_abort: AbortSignal) => peerPrimary.key);
  const from = vi.spyOn(Uint8Array, 'from');
  const prepare = f.vault.prepareWaitingPin(binding, original, peer);
  const index = from.mock.calls.findIndex(([value]) => value === original);
  const copy = from.mock.results[index]?.value as Uint8Array;

  from.mockRestore();
  expect([...copy]).toEqual([...original]);

  return { ...f, derive, first: prepare!(), finish, peer, copy, importKey };
}

it('does not let a late previous connect lock a newer explicit unlock of the same cached scope', async () => {
  const f = fixture();
  let resolve!: () => void;
  const unlock = vi.spyOn(BrowserVault.prototype, 'unlock');

  unlock.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  const old = f.vault.connect(binding, 'synthetic.example.test');
  const rejected = expect(old).rejects.toMatchObject({ code: 'stale-operation' });

  await vi.waitFor(() => expect(unlock).toHaveBeenCalledTimes(1));

  f.vault.lock();

  await f.vault.connect(binding, 'synthetic.example.test');

  expect(f.vault.ready()).toBe(true);
  resolve();

  await rejected;

  expect(f.vault.ready()).toBe(true);
});

it('retains fully opened custody across view release without a second PRF ceremony, but clears the display', async () => {
  const f = fixture();
  const secret = vi.mocked(PrfUnlock.prototype.secret);

  await f.vault.connect(binding, 'synthetic.example.test');

  await f.vault.read(context);

  f.vault.release();

  expect(f.vault.ready()).toBe(false);
  expect(f.vault.plaintext()).toBe('');
  expect(f.vault.isOpen(binding)).toBe(true);

  await f.vault.connect(binding, 'synthetic.example.test');

  expect(f.vault.ready()).toBe(true);
  expect(secret).toHaveBeenCalledTimes(1);
  expect(f.vault.resume({ ...binding, deviceId: '55555555-5555-4555-8555-555555555555' })).toBe(false);
  f.vault.lock();
  expect(f.vault.isOpen(binding)).toBe(false);

  await f.vault.connect(binding, 'synthetic.example.test');

  expect(secret).toHaveBeenCalledTimes(2);
});

it('synchronously cancels a pending ceremony on release instead of treating its late result as an opened vault', async () => {
  const f = fixture();
  let finish!: (bytes: Uint8Array) => void;
  const secret = vi.mocked(PrfUnlock.prototype.secret).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = f.vault.connect(binding, 'synthetic.example.test');
  const rejected = expect(pending).rejects.toMatchObject({ code: 'stale-operation' });

  await vi.waitFor(() => expect(secret).toHaveBeenCalled());

  f.vault.release();
  const late = new Uint8Array(32).fill(7);

  finish(late);

  await rejected;

  expect(f.vault.isOpen(binding)).toBe(false);
  expect(f.vault.ready()).toBe(false);
  expect(late.every((byte) => byte === 0)).toBe(true);
});

it('tracks an opened local binding for the active account and clears it on cancellation', async () => {
  const f = fixture();

  expect(f.vault.knownBindings()).toEqual([]);

  await f.vault.connect(binding, 'synthetic.example.test');

  expect(f.vault.knownBindings()).toEqual([binding]);
  f.cancellation.abort();
  expect(f.vault.knownBindings()).toEqual([]);
});

it('requires both resource key and independent device custody for an application view to resume', async () => {
  const f = fixture();

  vi.spyOn(DeviceCustody.prototype, 'unlock').mockResolvedValue(undefined);
  vi.spyOn(DeviceCustody.prototype, 'ready', 'get').mockReturnValue(true);

  await f.vault.connect(binding, 'synthetic.example.test');

  expect(f.vault.canResume(binding)).toBe(false);

  const custody = await f.vault.device(binding, 'synthetic.example.test');

  expect(f.vault.canResume(binding)).toBe(true);
  f.vault.release();
  expect(f.vault.canResume(binding)).toBe(true);

  const reused = await f.vault.device(binding, 'synthetic.example.test');

  expect(reused).toBe(custody);
  expect(DeviceCustody.prototype.unlock).toHaveBeenCalledOnce();
  const lock = vi.spyOn(custody, 'lock');

  f.vault.lockContext(binding);
  expect(lock).toHaveBeenCalledOnce();
  expect(f.vault.canResume(binding)).toBe(false);
});

it('keeps an unrelated opened scope available when another local unlock fails', async () => {
  const f = fixture();
  const other = {
    ...binding,
    key: { ...binding.key, scope: { kind: 'tenant' as const, tenantId: '55555555-5555-4555-8555-555555555555' } },
  };

  await f.vault.connect(binding, 'synthetic.example.test');

  await f.vault.connect(other, 'synthetic.example.test');

  f.vault.lockContext(other);

  expect(f.vault.isOpen(binding)).toBe(true);
  expect(f.vault.isOpen(other)).toBe(false);
  expect(f.vault.plaintext()).toBe('');
  f.vault.lock();
  expect(f.vault.isOpen(binding)).toBe(false);
});

const noop = () => undefined;

it('keeps the primary binding and gates sensitive work after both alternate wrappers open', async () => {
  const f = fixture();
  const alternate = { ...binding, method: 'pin-argon2id' as const, use: undefined, methodId: 'A'.repeat(43) };
  const cancellation = new AbortController().signal;

  vi.spyOn(PinUnlock.prototype, 'secret').mockResolvedValue(new Uint8Array(32));
  vi.spyOn(DeviceCustody.prototype, 'unlock').mockResolvedValue(undefined);
  vi.spyOn(DeviceCustody.prototype, 'ready', 'get').mockReturnValue(true);
  f.openStorage.mockResolvedValue({
    localPasskeys: { getPair: async () => ({ resource: { alternate: { context: alternate } } }) },
    close: vi.fn(),
  } as unknown as IndexedDbVaultStorage);

  await f.vault.openAlternate(binding, alternate, 'synthetic.example.test', cancellation, { pin: new Uint8Array(6) });

  expect(f.vault.ready()).toBe(false);
  expect(f.vault.canResume(binding)).toBe(false);

  f.vault.completeAlternate(binding);

  expect(f.vault.ready()).toBe(true);
  expect(f.vault.canResume(binding)).toBe(true);
  expect(f.vault.isSelected(binding)).toBe(true);
  expect(f.vault.knownBindings()).toEqual([binding]);
  expect(f.vault.openedWithPrimary(binding)).toBe(false);
  expect(() => f.vault.requirePrimary(binding)).toThrow(expect.objectContaining({ code: 'primary-required' }));
});
