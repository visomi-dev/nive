import { expect, it, vi } from 'vitest';
import {
  keyDomainId,
  VaultError,
  membershipRecipient,
  type DataContext,
  type DataEnvelope,
  type DeviceChallenge,
  type VaultStorage,
  type WrappedKey,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import { encodeBytes, WebCryptoCipher } from '../crypto/cipher';
import { membershipCrypto, WebCryptoDevices } from '../crypto/devices';

import { BrowserVault } from './browser-vault';
import { DeviceCustody } from './device-custody';
import type { AlternatePair, LocalPasskeyStorage } from './local-passkey';
import { PinUnlock, createPinMethodId } from './pin';

const encoder = new TextEncoder();

function localStorage() {
  const wrappers = new Map<string, WrappedKey>();
  const storage: VaultStorage = {
    getKey: async (id) => wrappers.get(id),
    putKey: async (id, wrapper) => {
      if (wrappers.has(id)) {
        throw new Error('duplicate wrapper');
      }

      wrappers.set(id, wrapper);
    },
    reserveEncryption: async () => undefined,
    getUnit: async () => undefined,
    putUnit: async () => undefined,
    deleteKey: async (id) => {
      wrappers.delete(id);
    },
    restore: async () => {
      throw new Error('unexpected whole-scope restore');
    },
    close: () => undefined,
  };

  return { storage, wrappers };
}

function note(binding: WrappingContext): DataContext {
  return {
    key: binding.key,
    objectId: crypto.randomUUID(),
    target: binding.key.scope,
    kind: 'record',
    revision: 1,
    schemaVersion: 1,
    previousCheckpoint: null,
  };
}

it.each(['rotating', 'surviving', 'recovered'] as const)(
  'unlocks generation two and reads retained history with a fresh PIN vault on the %s device',
  async (role) => {
    const ownerId = crypto.randomUUID();
    const binding: WrappingContext = {
      ownerId,
      deviceId: crypto.randomUUID(),
      origin: 'https://synthetic.example.test',
      method: 'pin-argon2id',
      use: undefined,
      methodId: createPinMethodId(crypto),
      key: {
        product: 'synthetic-example' as const,
        domain: 'private-resources',
        scope: { kind: 'resource', tenantId: crypto.randomUUID(), groupId: null, resourceId: crypto.randomUUID() },
        generation: 1,
      },
    };
    const next = { ...binding, key: { ...binding.key, generation: 2 } };
    const oldKey = crypto.getRandomValues(new Uint8Array(32));
    const newKey = crypto.getRandomValues(new Uint8Array(32));
    const cipher = new WebCryptoCipher(crypto);
    const oldNote = note(binding);
    const newNote = note(next);
    const before = encoder.encode('synthetic note before rotation');
    const after = encoder.encode('synthetic note after rotation');
    const source = await cipher.importDataKey(oldKey);
    const oldEnvelope = await cipher.seal(source, oldNote, before);
    const { storage, wrappers } = localStorage();
    const newVault = () =>
      new BrowserVault(ownerId, storage, new PinUnlock(async () => encoder.encode('048261')), cipher);
    const opened = newVault();

    try {
      if (role !== 'recovered') {
        await opened.install(binding, oldKey);
      }

      if (role === 'rotating') {
        await opened.advanceGeneration(next, newKey);
      } else {
        const devices = new WebCryptoDevices(crypto);
        const identity = await devices.createIdentity();
        const keys = await devices.publicKeys(identity);
        const challenge: DeviceChallenge = {
          format: 'visomi.device-enrollment',
          version: 1,
          key: role === 'recovered' ? next.key : binding.key,
          ownerId,
          deviceId: binding.deviceId,
          requestId: crypto.randomUUID(),
          challenge: encodeBytes(crypto.getRandomValues(new Uint8Array(32))),
          expiresAt: '2030-01-01T00:00:00.000Z',
          keys,
        };
        const recipient = await membershipRecipient(membershipCrypto(crypto), challenge, next.key);
        const delivery = await devices.seal(newKey, recipient);
        const delivered = await devices.open(identity.encryption.privateKey, recipient, delivery);

        try {
          await installDelivery(opened, next, delivered, {
            role,
            recipient,
            oldKey,
            oldDomain: binding.key,
            devices,
            privateKey: identity.encryption.privateKey,
          });
        } finally {
          delivered.fill(0);
        }
      }

      const newEnvelope = await opened.encrypt(newNote, after);

      opened.close();
      const persisted = wrappers.get(keyDomainId(ownerId, next.key));

      expect(persisted?.context).toEqual(next);
      expect(wrappers.size).toBe(2);
      const reloaded = newVault();

      try {
        expect(reloaded.state).toBe('locked');

        await reloaded.unlock(persisted!.context);

        await expect(reloaded.decrypt(oldNote, oldEnvelope)).resolves.toEqual(before);

        await expect(reloaded.decrypt(newNote, newEnvelope)).resolves.toEqual(after);

        await expect(reloaded.encrypt(oldNote, before)).rejects.toThrow();
      } finally {
        reloaded.close();
      }
    } finally {
      opened.close();
      oldKey.fill(0);
      newKey.fill(0);
    }
  },
);

it('defers passkey wrapping to an explicit unlock and preserves in-flight work on cancellation', async () => {
  const binding: WrappingContext = {
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: 'https://synthetic.example.test',
    method: 'passkey-prf',
    use: 'personal' as const,
    methodId: 'AQ',
    key: {
      product: 'synthetic-example' as const,
      domain: 'private-resources',
      scope: { kind: 'tenant', tenantId: crypto.randomUUID() },
      generation: 1,
    },
  };
  const next = { ...binding, key: { ...binding.key, generation: 2 } };
  const oldKey = crypto.getRandomValues(new Uint8Array(32));
  const newKey = crypto.getRandomValues(new Uint8Array(32));
  const { storage, wrappers } = localStorage();
  const secret = vi.fn(async (context: WrappingContext) => new Uint8Array(32).fill(context.key.generation));
  const vault = new BrowserVault(binding.ownerId, storage, { secret, cancel: vi.fn() }, new WebCryptoCipher(crypto));

  try {
    await vault.install(binding, oldKey);

    await expect(vault.advanceGeneration(next, newKey)).rejects.toMatchObject({ code: 'unlock-to-update' });

    expect(secret).toHaveBeenCalledExactlyOnceWith(binding);
    expect(wrappers.size).toBe(1);
    expect(vault.state).toBe('ready');

    let finishReservation!: () => void;
    const reserved = new Promise<void>((resolve) => (finishReservation = resolve));

    vi.spyOn(storage, 'reserveEncryption').mockReturnValueOnce(reserved);
    const pending = vault.encrypt(note(binding), encoder.encode('in-flight generation one'));
    const verified = expect(pending).resolves.toHaveProperty('context.key.generation', 1);

    secret.mockRejectedValueOnce(new VaultError('cancelled'));

    await expect(vault.advanceGeneration(next, newKey, true)).rejects.toMatchObject({ code: 'cancelled' });

    expect(wrappers.size).toBe(1);
    expect(vault.state).toBe('ready');
    finishReservation();

    await verified;

    await vault.advanceGeneration(next, newKey, true);

    expect(wrappers.get(keyDomainId(binding.ownerId, next.key))?.context).toEqual(next);

    await expect(vault.encrypt(note(next), encoder.encode('generation two'))).resolves.toHaveProperty(
      'context.key.generation',
      2,
    );
  } finally {
    oldKey.fill(0);
    newKey.fill(0);
    vault.close(false);
  }
});

async function installDelivery(
  opened: BrowserVault,
  next: WrappingContext,
  delivered: Uint8Array,
  {
    role,
    recipient,
    oldKey,
    oldDomain,
    devices,
    privateKey,
  }: {
    role: 'surviving' | 'recovered';
    recipient: Awaited<ReturnType<typeof membershipRecipient>>;
    oldKey: Uint8Array;
    oldDomain: WrappingContext['key'];
    devices: WebCryptoDevices;
    privateKey: CryptoKey;
  },
): Promise<void> {
  if (role === 'surviving') {
    await opened.advanceGeneration(next, delivered);
  } else {
    await opened.install(next, delivered);

    const historical = { ...recipient, key: oldDomain };
    const grant = await devices.seal(oldKey, historical);
    const restored = await devices.open(privateKey, historical, grant);

    try {
      await opened.installHistory(oldDomain, restored);
    } finally {
      restored.fill(0);
    }
  }
}

const pinUnlock = () => new PinUnlock(async () => encoder.encode('048261'));
const prfUnlock = () => ({ secret: async () => new Uint8Array(32).fill(9), cancel: vi.fn() });

it.each(['pin-argon2id', 'passkey-prf'] as const)(
  'opens the same current data and device identity with both wrappers for a %s primary',
  async (method) => {
    const common = {
      ownerId: crypto.randomUUID(),
      deviceId: crypto.randomUUID(),
      origin: 'https://synthetic.example.test',
      key: {
        product: 'synthetic-example' as const,
        domain: 'private-resources',
        scope: { kind: 'tenant' as const, tenantId: crypto.randomUUID() },
        generation: 2,
      },
    };
    const pin = { ...common, method: 'pin-argon2id' as const, use: undefined, methodId: createPinMethodId(crypto) };
    const passkey = { ...common, method: 'passkey-prf' as const, use: 'personal' as const, methodId: 'AQ' };
    const pinPrimary = method === 'pin-argon2id';
    const primary = pinPrimary ? pin : passkey;
    const alternate = pinPrimary ? passkey : pin;
    const primaryUnlock = pinPrimary ? pinUnlock : prfUnlock;
    const alternateUnlock = pinPrimary ? prfUnlock : pinUnlock;
    const { storage } = localStorage();
    const identities = new Map<string, DataEnvelope>();
    let pair: AlternatePair | undefined;
    const localPasskeys: LocalPasskeyStorage = {
      getPair: async () => pair,
      addPair: async (value) => {
        pair = value;
      },
      get: async () => undefined,
      add: async () => {
        throw new Error('unexpected single wrapper');
      },
    };
    const stored = {
      ...storage,
      localPasskeys,
      getUnit: async (id: string) => identities.get(id),
      putUnit: async (id: string, _revision: number, envelope: DataEnvelope) => {
        identities.set(id, envelope);
      },
    };
    const cipher = new WebCryptoCipher(crypto);
    const writer = new BrowserVault(common.ownerId, stored, primaryUnlock(), cipher);
    const existing = new DeviceCustody(stored, primary, primaryUnlock(), crypto);
    const reader = new BrowserVault(common.ownerId, stored, primaryUnlock(), cipher);
    const restored = new DeviceCustody(stored, primary, primaryUnlock(), crypto);
    const credential = alternateUnlock();

    try {
      await writer.initialize(primary);

      await existing.unlock(true);

      const publicKeys = await existing.publicKeys();
      const context = note(primary);
      const message = encoder.encode('synthetic note');
      const envelope = await writer.encrypt(context, message);

      await writer.addLocalAlternate(alternate, alternateUnlock(), new AbortController().signal, primaryUnlock());

      writer.lock();
      existing.lock();

      await reader.unlockLocalAlternate(primary, alternate, credential);

      await restored.unlock(false, undefined, { primary, binding: alternate, unlock: credential });

      await expect(restored.publicKeys()).resolves.toEqual(publicKeys);

      await expect(reader.decrypt(context, envelope)).resolves.toEqual(message);

      await expect(reader.hasHistory({ ...context.key, generation: 1 })).rejects.toHaveProperty(
        'code',
        'primary-required',
      );
    } finally {
      credential.cancel();
      writer.close();
      reader.close();
      existing.close();
      restored.close();
    }
  },
);

it('distinguishes a rejected PIN from a decryption failure after unlocking', async () => {
  const binding: WrappingContext = {
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: 'https://synthetic.example.test',
    method: 'pin-argon2id',
    use: undefined,
    methodId: createPinMethodId(crypto),
    key: {
      product: 'synthetic-example' as const,
      domain: 'private-resources',
      scope: { kind: 'tenant', tenantId: crypto.randomUUID() },
      generation: 1,
    },
  };
  const { storage } = localStorage();
  const cipher = new WebCryptoCipher(crypto);
  let pin = '048261';
  const vault = new BrowserVault(binding.ownerId, storage, new PinUnlock(async () => encoder.encode(pin)), cipher);

  try {
    await vault.initialize(binding);

    const context = note(binding);
    const envelope = await vault.encrypt(context, encoder.encode('Synthetic vault data'));

    pin = '999999';

    await expect(vault.unlock(binding)).rejects.toMatchObject({ code: 'pin-retry' });

    expect(vault.state).toBe('locked');

    pin = '048261';

    await vault.unlock(binding);

    expect(vault.state).toBe('ready');

    const invalidCiphertext = envelope.ciphertext.replace(/^./, (first) => (first === 'A' ? 'B' : 'A'));

    const invalid = { ...envelope, ciphertext: invalidCiphertext };

    await expect(vault.decrypt(context, invalid, 'candidate')).rejects.toMatchObject({ code: 'corrupt' });

    expect(vault.state).toBe('ready');

    await expect(vault.decrypt(context, envelope)).resolves.toEqual(encoder.encode('Synthetic vault data'));

    await expect(vault.decrypt(context, invalid)).rejects.toMatchObject({
      code: 'corrupt',
    });

    expect(vault.state).toBe('corrupt');
  } finally {
    vault.close();
  }
});
