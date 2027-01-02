import { keyDomainId, VaultError } from '@visomi-stack/shared-db';
import { createPinMethodId, deviceCustodyContext, PinUnlock } from '@visomi-stack/web-frontend-db';

import { hasKeptChangeDetails } from './kept-change-storage';
import { pendingVaultPinRetirements } from './vault-pin-recovery';
import {
  binding,
  cipher,
  environment as createEnvironment,
  newPin,
  randomCheckpoint,
  setup,
  target,
} from './vault-pin-recovery.fixture';

let fixture: Awaited<ReturnType<typeof setup>>;

beforeAll(async () => {
  const prepared = await setup();

  fixture = prepared;
}, 45_000);

function environment(variant: 'normal' | 'missing' | 'tampered' = 'normal') {
  return createEnvironment(fixture, variant);
}

it('normalizes valid words, reports pending generations, and leaves both stores untouched during preflight', async () => {
  const f = await environment();
  const verified = await f.ready(`  ${fixture.normal.saved.passphrase.toUpperCase().replaceAll(' ', '\t ')}  `);

  expect(verified.pendingGenerations).toEqual([1]);
  f.expectReadOnly();
  verified.cancel();

  const pin = newPin();

  await expect(verified.commit(pin)).rejects.toMatchObject({ code: 'cancelled' });

  expect(pin.every((byte) => byte === 0)).toBe(true);
  f.expectReadOnly();
});

it('warns about retiring review details without blocking or discarding a pending write', async () => {
  const f = await environment();

  f.state.reviewCopy = true;

  const prepared = await f.ready();

  await expect(hasKeptChangeDetails(f.replica, binding)).resolves.toBe(true);

  expect(f.removeLocalDrafts).not.toHaveBeenCalled();

  await expect(prepared.commit(newPin())).resolves.toMatchObject({ status: 'committed' });

  expect(f.removeLocalDrafts).not.toHaveBeenCalled();

  await expect(f.pending()).resolves.toBe(fixture.pending);
}, 30_000);

it('rejects wrong words, another account and another scope before any write', async () => {
  const f = await environment();
  const words = 'abacus '.repeat(12).trim();

  await expect(f.start(words)).rejects.toThrow();

  await expect(f.start(undefined, { ownerId: crypto.randomUUID() })).rejects.toMatchObject({
    code: 'recovery-required',
  });

  await expect(f.start(undefined, { target: { ...target, scopeId: crypto.randomUUID() } })).rejects.toMatchObject({
    code: 'recovery-required',
  });

  f.expectReadOnly();
});

it.each(['missing', 'tampered'] as const)(
  'rejects a signed roster with a %s historical grant without writing',
  async (variant) => {
    const f = await environment(variant);

    await expect(f.start()).rejects.toThrow();

    f.expectReadOnly();
  },
);

it.each(['older', 'conflicting'] as const)(
  'rejects a roster %s with respect to the membership pins',
  async (variant) => {
    const f = await environment();

    f.state.pin = { epoch: f.state.pin.epoch + Number(variant === 'older'), checkpoint: randomCheckpoint() };

    await expect(f.start()).rejects.toThrow();

    f.expectReadOnly();
  },
);

it('blocks a device-encrypted Personal draft before staging', async () => {
  const f = await environment();

  f.state.draft = true;

  await expect(f.start()).resolves.toMatchObject({
    status: 'blocked',
    reason: 'device-draft',
    pendingGenerations: [1],
  });

  f.expectReadOnly();
});

it('binds consent to the exact draft and carries it across the swap for later cleanup', async () => {
  const f = await environment();

  f.state.draft = true;

  const first = await f.start();

  if (first.status !== 'blocked') {
    throw new Error('Expected a draft warning');
  }

  const prepared = await f.start(undefined, {}, first.draftConsent);

  if (prepared.status !== 'ready') {
    throw new Error('Expected the exact draft to be authorized');
  }

  f.state.draftRevision++;

  const updated = await prepared.commit(newPin());

  if (updated.status !== 'blocked') {
    throw new Error('Expected consent to be requested again');
  }

  expect(updated.draftConsent).not.toEqual(first.draftConsent);
  f.expectReadOnly();

  const confirmed = await f.start(undefined, {}, updated.draftConsent);

  if (confirmed.status !== 'ready') {
    throw new Error('Expected the updated draft to be authorized');
  }

  await expect(confirmed.commit(newPin())).resolves.toMatchObject({
    status: 'committed',
    draft: { deviceId: binding.deviceId, digest: updated.draftConsent.discardDeviceDraft },
  });

  expect(f.state.draft).toBe(true);
}, 30_000);

it('enforces both the historical delivery and the active membership limit before staging', async () => {
  const f = await environment();

  f.state.history = Array.from({ length: 65 }, (_, index) => index + 1);

  await expect(f.start()).rejects.toMatchObject({ code: 'quota' });

  f.state.history = [1];

  await f.fillRoster();

  await expect(f.start()).rejects.toMatchObject({ code: 'quota' });

  f.expectReadOnly();
}, 45_000);

it('keeps the old binding when a draft appears during approval', async () => {
  const f = await environment();
  const verified = await f.ready();

  f.state.draftAfterApproval = true;

  const blocked = await verified.commit(newPin());

  expect(blocked).toMatchObject({ status: 'blocked', reason: 'device-draft' });

  await expect(f.start()).resolves.toEqual(blocked);

  const active = await f.vault.getLatestKey(binding.ownerId, binding.key);

  expect(active).toEqual(fixture.old);
  expect(f.commitPinReplacement).not.toHaveBeenCalled();
}, 30_000);

it('resumes before approval, reconciles a lost response, and reports pending retirement after commit', async () => {
  const f = await environment();
  const pending = structuredClone(fixture.pending);

  f.state.history = [];

  const before = await f.ready();
  const pin = newPin();

  f.state.fail = 'request';

  await expect(before.commit(pin)).rejects.toMatchObject({ code: 'unavailable' });

  expect(pin.every((byte) => byte === 0)).toBe(true);

  const staged = await f.vault.pinReplacement(binding.ownerId, binding.key);

  const custody = await f.vault.getKey(keyDomainId(binding.ownerId, deviceCustodyContext(staged!.recipient).key));
  const beforeApproval = await f.vault.getLatestKey(binding.ownerId, binding.key);

  expect(staged?.status).toBe('staged');
  expect(custody).toBeDefined();
  expect(beforeApproval).toEqual(fixture.old);

  f.state.fail = 'response';

  const afterRequest = await f.ready();

  await expect(afterRequest.commit(newPin())).rejects.toMatchObject({ code: 'unavailable' });

  const afterLostResponse = await f.vault.getLatestKey(binding.ownerId, binding.key);

  expect(afterLostResponse).toEqual(fixture.old);

  f.state.fail = undefined;

  await f.fillRoster();

  const differentPin = await f.ready();

  await expect(differentPin.commit(new TextEncoder().encode('765432'))).rejects.toMatchObject({ code: 'quota' });

  const afterApproval = await f.ready();
  const committed = await afterApproval.commit(newPin());

  expect(committed).toMatchObject({
    status: 'committed',
    retirements: [{ deviceId: binding.deviceId }],
    recipient: { deviceId: staged?.recipient.deviceId },
  });

  await expect(pendingVaultPinRetirements({ vault: f.vault, ownerId: binding.ownerId, target })).resolves.toEqual([
    binding.deviceId,
  ]);

  expect(f.stagePinReplacement).toHaveBeenCalledTimes(1);
  expect(f.api.vault.mock.calls.filter(([path]) => path.endsWith('/devices/approve'))).toHaveLength(1);
  expect(f.commitPinReplacement).toHaveBeenCalledTimes(1);

  const { wrappers, recipient } = f.commitPinReplacement.mock.calls[0][0];
  const active = await f.vault.getLatestKey(binding.ownerId, binding.key);
  const retained = await f.pending();

  expect(wrappers.map(({ context }) => context.key.generation)).toEqual([1, 2]);
  expect(active).toMatchObject({ context: recipient });
  expect(retained).toEqual(pending);
  expect(f.advanceMembership).not.toHaveBeenCalled();

  const unlock = new PinUnlock(async () => newPin());
  const secret = await unlock.secret(recipient);

  try {
    const history = await cipher.unwrap(secret, wrappers[0].context, wrappers[0]);
    const current = await cipher.unwrap(secret, wrappers[1].context, wrappers[1]);

    expect(history).toEqual(fixture.historyKey);
    expect(current).toEqual(fixture.raw);
  } finally {
    secret.fill(0);
    unlock.cancel();
  }
}, 45_000);

it.each(['different PIN', 'different wrapper', 'missing recovery copy'] as const)(
  'supersedes an abandoned attempt with a %s',
  async (reason) => {
    const f = await environment();
    const prepared = await f.ready();

    f.state.fail = 'request';

    await expect(prepared.commit(newPin())).rejects.toMatchObject({ code: 'unavailable' });

    const stage = await f.vault.pinReplacement(binding.ownerId, binding.key);

    if (stage?.status !== 'staged') {
      throw new Error('Missing staged recipient');
    }

    if (reason === 'different wrapper') {
      const wrapper = await cipher.wrap(new Uint8Array(32).fill(6), fixture.raw, binding);

      f.replaceLocal(wrapper);
    } else if (reason === 'missing recovery copy') {
      f.setReceipt({ ...stage, recoveryDeviceId: crypto.randomUUID() });
    } else if (reason === 'different PIN') {
      const reload = await f.ready();

      f.getKey.mockRejectedValueOnce(new VaultError('unavailable'));

      await expect(reload.commit(newPin())).rejects.toMatchObject({ code: 'unavailable' });

      expect(f.stagePinReplacement).toHaveBeenCalledTimes(1);
    }

    const retry = await f.ready();
    const supplied = reason === 'different PIN' ? new TextEncoder().encode('765432') : newPin();

    await expect(retry.commit(supplied)).rejects.toMatchObject({ code: 'unavailable' });

    expect(f.stagePinReplacement).toHaveBeenCalledTimes(2);
    const [replacement] = f.stagePinReplacement.mock.calls[1];

    expect(replacement.expected?.recipient.deviceId).toBe(stage.recipient.deviceId);
    expect(replacement.recipient.deviceId).not.toBe(stage.recipient.deviceId);
  },
  30_000,
);

it('requires valid words after a completed recovery and recognizes the current PIN without writing', async () => {
  const f = await environment();
  const primary = { ...binding, method: 'pin-argon2id' as const, use: undefined, methodId: createPinMethodId(crypto) };
  const unlock = new PinUnlock(async () => newPin());
  const secret = await unlock.secret(primary);

  try {
    const wrapper = await cipher.wrap(secret, fixture.raw, primary);

    f.replaceLocal(wrapper);
  } finally {
    secret.fill(0);
    unlock.cancel();
  }

  const retireDeviceId = crypto.randomUUID();

  f.setReceipt({ status: 'committed', recipient: binding, retirements: [{ deviceId: retireDeviceId }] });

  await expect(f.start('bad input')).rejects.toThrow();

  await expect(pendingVaultPinRetirements({ vault: f.vault, ownerId: binding.ownerId, target })).resolves.toEqual([
    retireDeviceId,
  ]);

  const prepared = await f.ready();
  const malformed = await f.ready();

  await expect(prepared.commit(newPin())).resolves.toEqual({ status: 'current-pin' });

  await expect(malformed.commit(new Uint8Array(3))).rejects.toMatchObject({ code: 'pin-invalid' });

  f.expectReadOnly();
}, 30_000);

it.each(['teardown', 'timeout'] as const)(
  'clears the PIN after %s and leaves an unsubmitted attempt read-only',
  async (reason) => {
    const timeout = new AbortController();
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);

    try {
      const f = await environment();
      const prepared = await f.ready();
      const pin = newPin();

      if (reason === 'teardown') {
        f.signal.abort();
      } else {
        timeout.abort();

        expect(clock).toHaveBeenCalledWith(300_000);
      }

      await expect(prepared.commit(pin)).rejects.toMatchObject({ code: 'cancelled' });

      expect(pin.every((byte) => byte === 0)).toBe(true);
      f.expectReadOnly();
    } finally {
      clock.mockRestore();
    }
  },
);
