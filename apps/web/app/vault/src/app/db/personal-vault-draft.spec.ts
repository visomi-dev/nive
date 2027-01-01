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
    key: {
      ...vaultLocalKey({ product: 'synthetic-example', tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() }),
      generation: 1,
    },
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: 'https://synthetic.example.test',
    method: 'passkey-prf',
    use: 'personal' as const,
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
  const rows = new Map<string, DataEnvelope | DataEnvelope[]>();
  const enqueue = vi.fn(async () => undefined);
  const drafts = {
    localDraft: async (key: string) => rows.get(key),
    saveLocalDraft: async (
      key: string,
      _before: unknown,
      next: DataEnvelope | DataEnvelope[] | undefined,
      authorize: () => void,
    ) => {
      authorize();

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
    const v2 = { version: 2, accounts: [], movements: [], budgets: [], imports: [] };
    const draft = await store.save(JSON.stringify(v2), 3);
    const pin = { cursor: 0, checkpoint: null, generation: 1, epoch: 1 };
    const requireWriter = vi.fn().mockRejectedValueOnce(new VaultError('writer-sync-required')).mockResolvedValue(pin);
    const write = {} as PendingWrite;
    const prepare = vi.fn(async (_draft: typeof draft) => write);

    await expect(store.promote(draft, { requireWriter }, prepare)).rejects.toMatchObject({
      code: 'writer-sync-required',
    });

    expect(prepare).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();

    await expect(store.read()).resolves.toEqual(draft);

    await store.promote(draft, { requireWriter }, prepare);

    const [promoted] = prepare.mock.lastCall!;

    expect({ ...promoted, text: JSON.parse(promoted.text) }).toEqual({
      ...draft,
      text: v2,
    });

    expect(f.enqueue).toHaveBeenCalledExactlyOnceWith('synthetic-replica', write, pin, {
      current: expect.any(Function),
      localDraft: { key: store.key, envelope: draft.envelope },
    });
  } finally {
    f.vault.close();
    f.device.close();
  }
});

it('normalizes an unsigned v2 draft only for promotion and keeps its original base revision', async () => {
  const f = await fixture();

  try {
    const store = f.create();
    const account = { id: crypto.randomUUID(), name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' };
    const v2 = { version: 2, accounts: [account], movements: [] };
    const draft = await store.save(JSON.stringify(v2), 7);
    const requireWriter = vi.fn().mockResolvedValue({ cursor: 0, checkpoint: null, generation: 1, epoch: 1 });
    const write = {} as PendingWrite;
    let revision = 8;
    const prepare = vi.fn(async ({ baseRevision }: typeof draft) => {
      if (baseRevision !== revision) {
        throw new VaultError('revision-conflict');
      }

      return write;
    });

    await expect(store.promote(draft, { requireWriter }, prepare)).rejects.toMatchObject({ code: 'revision-conflict' });

    expect(f.enqueue).not.toHaveBeenCalled();

    await expect(store.read()).resolves.toEqual(draft);

    revision = 7;

    await store.promote(draft, { requireWriter }, prepare);

    const [promoted] = prepare.mock.lastCall!;

    expect({ ...promoted, text: JSON.parse(promoted.text) }).toEqual({
      ...draft,
      text: { ...v2, budgets: [], imports: [] },
    });

    expect(f.enqueue).toHaveBeenCalledOnce();
  } finally {
    f.vault.close();
    f.device.close();
  }
});

it('keeps large drafts encrypted across reload and rejects swapped parts', async () => {
  const f = await fixture();

  try {
    const draft = await f.create().save('Synthetic 🧾'.repeat(150_000), 7);

    expect(Array.isArray(draft.envelope)).toBe(true);
    expect(JSON.stringify(draft.envelope)).not.toContain('Synthetic');

    await expect(f.create().read()).resolves.toEqual(draft);

    f.rows.set(f.create().key, [...(draft.envelope as DataEnvelope[])].reverse());

    await expect(f.create().read()).rejects.toMatchObject({ code: 'corrupt' });
  } finally {
    f.vault.close();
    f.device.close();
  }
});

it('marks a Personal offline save only once it reaches the local draft write', async () => {
  const f = await fixture();

  try {
    const beforeWrite = vi.fn(() => expect(f.rows.size).toBe(0));

    await f.create().save('Synthetic offline change', 1, undefined, vi.fn(), beforeWrite);

    expect(beforeWrite).toHaveBeenCalledOnce();
    expect(f.rows.size).toBe(1);
  } finally {
    f.vault.close();
    f.device.close();
  }
});
