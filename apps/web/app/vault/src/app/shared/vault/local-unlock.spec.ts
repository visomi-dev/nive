import { describe, expect, it, vi } from 'vitest';
import { VaultError, type WrappingContext } from '@visomi-stack/shared-db';

import type { ClientDatabase } from '../db/database';
import { VaultUnlockPaused } from '../db/vault-retry';
import { retainCombinedPrf } from '../passkey/combined-prf';

import type { VaultSession } from './vault-session';
import { browserPrfUnlock, openLocalVault } from './local-unlock';
import { WaitingPinFailed } from './waiting-pin';

const target = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  scopeId: '22222222-2222-4222-8222-222222222222',
  objectId: '33333333-3333-4333-8333-333333333333',
};
const binding: WrappingContext = {
  key: {
    product: 'synthetic-example',
    domain: 'private-resources',
    scope: { kind: 'resource', tenantId: target.tenantId, groupId: null, resourceId: target.scopeId },
    generation: 2,
  },
  ownerId: '44444444-4444-4444-8444-444444444444',
  deviceId: '55555555-5555-4555-8555-555555555555',
  method: 'pin-argon2id',
  methodId: 'A'.repeat(43),
  origin: 'https://synthetic.example.test',
};

function fixture() {
  const controller = new AbortController();
  const custody = { lock: vi.fn() };
  const storage = {
    close: vi.fn(),
    pin: vi.fn(async () => ({ cursor: 8, checkpoint: 'synthetic-checkpoint', generation: 2, epoch: 3 })),
  };
  const vault = {
    localLatestBinding: vi.fn(async () => binding),
    connect: vi.fn(async () => undefined),
    device: vi.fn(async () => custody),
    lock: vi.fn(),
    lockContext: vi.fn(),
    canResume: vi.fn(() => false),
    openedWithPrimary: vi.fn(() => true),
    resume: vi.fn(() => true),
    completeAlternate: vi.fn(),
    localAlternate: vi.fn<(binding: WrappingContext) => Promise<WrappingContext | undefined>>(),
    openAlternate: vi.fn(async () => custody),
    takeWaitingPin: vi.fn(),
  };
  const database = { replica: vi.fn(async () => storage) };
  const options = {
    vault: vault as unknown as VaultSession,
    database: database as unknown as ClientDatabase,
    key: { product: binding.key.product, domain: binding.key.domain, scope: binding.key.scope },
    rpId: 'synthetic.example.test',
    pin: new TextEncoder().encode('012345'),
    ownerId: binding.ownerId,
    signal: controller.signal,
    current: () => {
      if (controller.signal.aborted) {
        throw new VaultError('stale-operation');
      }
    },
  };

  return { options, controller, vault, database, custody, storage };
}

describe('local PIN connection ownership and rollback boundary', () => {
  it('opens local custody without a transport or a WebAuthn dependency and transfers the persisted pins intact', async () => {
    const f = fixture();
    const result = await openLocalVault(f.options);

    expect(f.vault.localLatestBinding).toHaveBeenCalledWith(f.options.key);
    expect(f.vault.connect).toHaveBeenCalledWith(binding, f.options.rpId, false, {
      pin: f.options.pin,
      initialKey: undefined,
    });

    expect(result.pinned).toEqual({ cursor: 8, checkpoint: 'synthetic-checkpoint', generation: 2, epoch: 3 });
    expect(result.storage).toBe(f.storage);
    expect(f.storage.close).not.toHaveBeenCalled();
  });

  it('keeps an older primary key readable while preserving the newer replica generation pin', async () => {
    const f = fixture();

    f.storage.pin.mockResolvedValueOnce({ cursor: 8, checkpoint: 'synthetic-checkpoint', generation: 3, epoch: 3 });

    await expect(openLocalVault(f.options)).resolves.toMatchObject({ binding, pinned: { generation: 3 } });

    expect(f.storage.close).not.toHaveBeenCalled();
    expect(f.vault.lockContext).not.toHaveBeenCalled();
  });

  it('closes a late connection after cancellation without locking a newer selected vault', async () => {
    const f = fixture();

    f.database.replica.mockImplementationOnce(async () => {
      f.controller.abort();

      return f.storage;
    });

    await expect(openLocalVault(f.options)).rejects.toMatchObject({ code: 'stale-operation' });

    expect(f.storage.close).toHaveBeenCalledOnce();
    expect(f.vault.lock).not.toHaveBeenCalled();
    expect(f.vault.lockContext).not.toHaveBeenCalled();
  });

  it('locks the unlocked resource if signing custody cannot be restored', async () => {
    const f = fixture();

    f.vault.device.mockRejectedValueOnce(new VaultError('corrupt'));

    await expect(openLocalVault(f.options)).rejects.toMatchObject({ code: 'corrupt' });

    expect(f.database.replica).not.toHaveBeenCalled();
    expect(f.vault.lockContext).toHaveBeenCalledWith(binding);
  });

  it('does not reinterpret a PRF binding as PIN fallback', async () => {
    const f = fixture();

    f.vault.localLatestBinding.mockResolvedValueOnce({ ...binding, method: 'passkey-prf', use: 'personal' as const });

    await expect(openLocalVault(f.options)).rejects.toMatchObject({ code: 'recovery-required' });

    expect(f.vault.connect).not.toHaveBeenCalled();
  });
});

it('does not lock retained custody used by a newer view when an obsolete local connection finishes late', async () => {
  const f = fixture();

  f.vault.canResume.mockReturnValue(true);
  f.database.replica.mockImplementationOnce(async () => {
    f.controller.abort();

    return f.storage;
  });

  await expect(openLocalVault({ ...f.options, pin: undefined })).rejects.toMatchObject({ code: 'stale-operation' });

  expect(f.storage.close).toHaveBeenCalledOnce();
  expect(f.custody.lock).not.toHaveBeenCalled();
  expect(f.vault.lock).not.toHaveBeenCalled();
  expect(f.vault.lockContext).not.toHaveBeenCalled();
});

it('opens both alternate wrappers while retaining the primary for replica selection and resume', async () => {
  const f = fixture();
  const alternate = { ...binding, method: 'passkey-prf' as const, use: 'personal' as const, methodId: 'AQ' };

  f.vault.localAlternate.mockResolvedValue(alternate);

  const opened = await openLocalVault({ ...f.options, method: alternate.method, pin: undefined, allowPasskey: true });

  expect(f.vault.openAlternate).toHaveBeenCalledWith(binding, alternate, f.options.rpId, f.options.signal, {
    pin: undefined,
    credentials: undefined,
  });

  expect(f.vault.completeAlternate).toHaveBeenCalledWith(binding);
  expect(f.vault.connect).not.toHaveBeenCalled();
  expect(opened.binding).toBe(binding);
  expect(opened.custody).toBe(f.custody);
});

it('requires the primary if the replica generation advances during an alternate unlock', async () => {
  const f = fixture();
  const alternate = { ...binding, method: 'passkey-prf' as const, use: 'personal' as const, methodId: 'AQ' };

  f.vault.localAlternate.mockResolvedValue(alternate);
  f.storage.pin.mockResolvedValueOnce({ cursor: 8, checkpoint: 'synthetic-checkpoint', generation: 3, epoch: 3 });

  await expect(
    openLocalVault({ ...f.options, method: alternate.method, pin: undefined, allowPasskey: true }),
  ).rejects.toMatchObject({ code: 'primary-required' });

  expect(f.vault.completeAlternate).not.toHaveBeenCalled();
  expect(f.vault.lockContext).toHaveBeenCalledWith(binding);
});

it('rejects an alternate retired while its custody opened and leaves primary unlock available', async () => {
  const f = fixture();
  const alternate = { ...binding, method: 'passkey-prf' as const, use: 'personal' as const, methodId: 'AQ' };

  f.vault.localAlternate.mockResolvedValueOnce(alternate).mockResolvedValueOnce(undefined);

  await expect(
    openLocalVault({ ...f.options, method: alternate.method, pin: undefined, allowPasskey: true }),
  ).rejects.toHaveProperty('code', 'primary-required');

  expect(f.vault.completeAlternate).not.toHaveBeenCalled();
  expect(f.vault.lockContext).toHaveBeenCalledWith(binding);

  await expect(openLocalVault(f.options)).resolves.toHaveProperty('binding', binding);
});

it('keeps the passkey wait through the PRF error boundary without prompting the authenticator', async () => {
  const get = vi.fn();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ csrfToken: 'synthetic' }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
  const view = {
    crypto,
    fetch,
    isSecureContext: true,
    location: new URL(binding.origin),
    navigator: { onLine: true, credentials: { get } },
  } as unknown as Window;

  Object.defineProperty(view, 'top', { value: view });

  const prf = browserPrfUnlock(view, 'synthetic.example.test');
  const signal = new AbortController().signal;

  await expect(
    prf.forDevice({ ...binding, method: 'passkey-prf', use: 'personal' as const, methodId: 'AQ' }, signal),
  ).rejects.toBeInstanceOf(VaultUnlockPaused);

  expect(get).not.toHaveBeenCalled();
});

it('silently consumes a mismatched waiting PIN and never locks the source vault', async () => {
  const f = fixture();
  const unlock = { secret: vi.fn(), cancel: vi.fn() };

  f.vault.takeWaitingPin.mockReturnValueOnce(unlock);
  f.vault.connect.mockRejectedValueOnce(new VaultError('pin-retry'));
  const options = { ...f.options, pin: undefined, waitingPin: true };

  await expect(openLocalVault(options)).rejects.toBeInstanceOf(WaitingPinFailed);

  await expect(openLocalVault(options)).rejects.toBeInstanceOf(WaitingPinFailed);

  expect(f.vault.connect).toHaveBeenCalledOnce();
  expect(unlock.cancel).toHaveBeenCalled();
  expect(f.vault.lock).not.toHaveBeenCalled();
  expect(f.vault.lockContext).toHaveBeenCalledWith(binding);
});

it('uses a waiting PIN for the existing alternate and never requests an authenticator', async () => {
  const f = fixture();
  const primary = { ...binding, method: 'passkey-prf' as const, use: 'household' as const, methodId: 'AQ' };
  const unlock = { secret: vi.fn(), cancel: vi.fn() };

  f.vault.localLatestBinding.mockResolvedValue(primary);
  f.vault.localAlternate.mockResolvedValue(binding);
  f.vault.takeWaitingPin.mockReturnValueOnce(unlock);

  await expect(
    openLocalVault({ ...f.options, pin: undefined, method: binding.method, waitingPin: true }),
  ).resolves.toHaveProperty('binding', primary);

  expect(f.vault.openAlternate).toHaveBeenCalledWith(primary, binding, f.options.rpId, f.options.signal, {
    credentials: undefined,
    evaluated: unlock,
    pin: undefined,
  });
});

it('opens with a binding-specific waiting passkey and stops when the result is gone', async () => {
  const f = fixture();
  const primary: WrappingContext = { ...binding, method: 'passkey-prf', use: 'household', methodId: 'AQ' };
  const get = vi.fn();
  const view = Object.assign(new EventTarget(), {
    location: new URL(binding.origin),
    navigator: { credentials: { get } },
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
  }) as unknown as Window;

  f.vault.localLatestBinding.mockResolvedValue(primary);

  const key = await crypto.subtle.importKey('raw', new Uint8Array(32), 'HKDF', false, ['deriveKey']);

  retainCombinedPrf(
    view,
    primary.ownerId,
    primary.methodId,
    {
      keys: { household: key },
      expiresAt: Date.now() + 60_000,
      householdUnavailable: false,
      personalUnavailable: false,
      discard: vi.fn(),
      bindings: [primary],
    },
    f.options.signal,
  );

  const options = { ...f.options, view, pin: undefined, allowPasskey: true, heldPasskeyOnly: true };

  try {
    await expect(openLocalVault(options)).resolves.toHaveProperty('binding', primary);

    await expect(openLocalVault(options)).rejects.toMatchObject({ code: 'unavailable' });

    expect(f.vault.connect).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
  } finally {
    f.controller.abort();
  }
});
