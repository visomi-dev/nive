import { webcrypto } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { WebCryptoDevices } from '../crypto/devices';

import { provisionDeviceIdentity, restoreDeviceIdentity } from './identity-custody';

const crypto = webcrypto as unknown as Crypto;
const devices = new WebCryptoDevices(crypto);

describe('device private key custody', () => {
  it('protects provisioning bytes once, clears them and restores nonextractable operational keys', async () => {
    let transient: Uint8Array = new Uint8Array();
    let backup: Uint8Array = new Uint8Array();
    const first = await provisionDeviceIdentity(crypto, async (material) => {
      transient = material;
      backup = Uint8Array.from(material);
    });

    expect(transient.every((value) => value === 0)).toBe(true);
    const restored = await restoreDeviceIdentity(crypto, backup);
    const firstKeys = await devices.publicKeys(first);
    const restoredKeys = await devices.publicKeys(restored);

    expect(restoredKeys).toEqual(firstKeys);
    expect(restored.signing.privateKey.extractable).toBe(false);
    expect(restored.encryption.privateKey.extractable).toBe(false);
    backup.fill(0);
  });

  it('restores an identity when RSA-OAEP decryption drops leading zero bytes', async () => {
    let backup: Uint8Array = new Uint8Array();
    const first = await provisionDeviceIdentity(crypto, async (material) => {
      backup = Uint8Array.from(material);
    });
    const expected = await devices.publicKeys(first);
    const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation((buffer) => {
      const bytes = buffer as Uint8Array;

      bytes.fill(1);
      bytes.fill(0, 0, 2);

      return buffer;
    });
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let droppedBytes = 0;
    const decryptWithoutLeadingZeros = vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => {
      const decrypted = await decrypt(...args);
      const bytes = new Uint8Array(decrypted);
      const start = bytes.findIndex((byte) => byte !== 0);

      droppedBytes = start === -1 ? bytes.length : start;
      const truncated = bytes.slice(droppedBytes);

      bytes.fill(0);

      return truncated.buffer;
    });

    try {
      const restored = await restoreDeviceIdentity(crypto, backup);
      const keys = await devices.publicKeys(restored);

      expect(keys).toEqual(expected);
      expect(decryptWithoutLeadingZeros).toHaveBeenCalledOnce();
      expect(droppedBytes).toBe(2);
      expect(random).toHaveBeenCalledExactlyOnceWith(new Uint8Array(32));
    } finally {
      decryptWithoutLeadingZeros.mockRestore();
      random.mockRestore();
      backup.fill(0);
    }
  });

  it('clears transient private material if encryption or local commit fails', async () => {
    let transient: Uint8Array = new Uint8Array();

    await expect(
      provisionDeviceIdentity(crypto, async (material) => {
        transient = material;

        throw new Error('synthetic_storage_failure');
      }),
    ).rejects.toThrow('synthetic_storage_failure');

    expect(transient.length).toBeGreaterThan(1000);
    expect(transient.every((value) => value === 0)).toBe(true);
  });

  it.each([new Uint8Array(), new Uint8Array(8193), new Uint8Array(20), new Uint8Array([0, 0, 0, 2])])(
    'rejects malformed or unsupported private material',
    async (material) => {
      await expect(restoreDeviceIdentity(crypto, material)).rejects.toMatchObject({ code: 'key-invalid' });
    },
  );
});
