import {
  dataEnvelopeSchema,
  VaultError,
  type DataEnvelope,
  type VaultStorage,
  type WrappedKey,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { BrowserVault, DeviceCustody, WebCryptoCipher, type PendingWrite } from '@visomi-stack/web-frontend-db';

import { vaultLocalKey } from './vault-contracts';
import { PersonalVaultDraft } from './personal-vault-draft';

async function fixture() {
  const binding: WrappingContext = {
    key: { ...vaultLocalKey({ tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() }), generation: 1 },
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: 'https://synthetic.example.test',
    method: 'passkey-prf',
    methodId: 'AQ',
  };
  const keys = new Map<string, WrappedKey>();
  const units = new Map<string, DataEnvelope>();
  const reserveEncryption = vi.fn<VaultStorage['reserveEncryption']>(async () => undefined);
  const storage: VaultStorage = {
    getKey: async (id) => keys.get(id),
    putKey: async (id, envelope) => {
      keys.set(id, envelope);
    },
    deleteKey: async (id) => {
      keys.delete(id);
    },
    getUnit: async (id) => units.get(id),
    putUnit: async (id, _revision, envelope) => {
      units.set(id, envelope);
    },
    reserveEncryption,
    restore: vi.fn(),
    close: vi.fn(),
  };
  const unlock = { secret: async () => new Uint8Array(32).fill(7), cancel: () => undefined };
  const device = new DeviceCustody(storage, binding, unlock, crypto);
  const vault = new BrowserVault(binding.ownerId, storage, unlock, new WebCryptoCipher(crypto));
  const rows = new Map<string, DataEnvelope>();
  const enqueue = vi.fn(async () => undefined);
  const drafts = {
    localDraft: async (key: string) => rows.get(key),
    saveLocalDraft: async (key: string, _before: unknown, next: DataEnvelope | undefined) => {
      if (next) {
        rows.set(key, next);
      } else {
        rows.delete(key);
      }
    },
    enqueue,
  };
  const create = (custody = device) =>
    new PersonalVaultDraft(drafts, custody, 'synthetic-replica', binding, { crypto, current: vi.fn() });

  await vault.initialize(binding);

  vault.writer.begin(binding);

  await device.unlock(true);

  reserveEncryption.mockClear();

  return { binding, storage, vault, device, unlock, drafts, rows, enqueue, create, reserveEncryption };
}

it('reopens and edits encrypted local drafts with device custody without spending the Vault writer budget', async () => {
  const f = await fixture();

  try {
    const original = await f.create().save('synthetic private ledger', 7);

    expect(f.rows.size).toBe(1);
    expect(dataEnvelopeSchema.parse([...f.rows.values()][0]).context.key.domain).toBe('device-custody');
    expect(JSON.stringify([...f.rows.values()])).not.toContain('synthetic private ledger');
    expect(f.reserveEncryption).toHaveBeenCalledTimes(1);
    expect(f.reserveEncryption.mock.calls[0][0]).toContain('device-custody');

    f.device.lock();

    await expect(f.create().read()).rejects.toMatchObject({ code: 'locked' });

    const reopened = new DeviceCustody(f.storage, f.binding, f.unlock, crypto);

    try {
      await reopened.unlock();

      const store = f.create(reopened);

      await expect(store.read()).resolves.toEqual(original);

      const edited = await store.save('synthetic revised ledger', 8, original);

      expect(edited.baseRevision).toBe(7);
      expect(edited.id).not.toBe(original.id);

      await expect(f.create(reopened).read()).resolves.toEqual(edited);
    } finally {
      reopened.close();
    }
  } finally {
    f.vault.close();
    f.device.close();
  }
});

it('keeps the draft until a reconciled writer can prepare and queue it', async () => {
  const f = await fixture();

  try {
    const store = f.create();
    const draft = await store.save('synthetic pending edit', 3);
    const pin = { cursor: 0, checkpoint: null, generation: 1, epoch: 1 };
    const requireWriter = vi.fn().mockRejectedValueOnce(new VaultError('writer-sync-required')).mockResolvedValue(pin);
    const write = {} as PendingWrite;
    const prepare = vi.fn(async () => write);

    await expect(store.promote(draft, { requireWriter }, prepare)).rejects.toMatchObject({
      code: 'writer-sync-required',
    });

    expect(prepare).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();

    await expect(store.read()).resolves.toEqual(draft);

    await store.promote(draft, { requireWriter }, prepare);

    expect(prepare).toHaveBeenCalledWith(draft);
    expect(f.enqueue).toHaveBeenCalledExactlyOnceWith('synthetic-replica', write, pin, {
      current: expect.any(Function),
      localDraft: { key: store.key, envelope: draft.envelope },
    });
  } finally {
    f.vault.close();
    f.device.close();
  }
});
