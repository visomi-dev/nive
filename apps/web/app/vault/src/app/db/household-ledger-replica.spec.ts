import { createHouseholdLedger, householdLedgerObjectId, splitHouseholdLedger } from '@nive/household';
import { vaultLocalKey, type DataEnvelope, type WrappingContext } from '@visomi-stack/shared-db';
import { WebCryptoCipher } from '@visomi-stack/web-frontend-db';
import { expect, it, vi } from 'vitest';

import type { VaultSession } from '../shared/vault/vault-session';

import { openHouseholdObject } from './household-ledger-replica';

it('authenticates and opens a fully cached Household without network access', async () => {
  const key = {
    ...vaultLocalKey({ product: 'synthetic-example', tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() }),
    generation: 1,
  };
  const binding = { key } as WrappingContext;
  const cipher = new WebCryptoCipher(crypto);
  const dataKey = await cipher.importDataKey(crypto.getRandomValues(new Uint8Array(32)));
  const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
  const legacy = createHouseholdLedger('MXN', owner);
  const ledger = {
    ...legacy,
    expenses: [
      {
        id: crypto.randomUUID(),
        payerId: owner.id,
        date: '2026-12-01',
        amountMinor: '500',
        description: 'Synthetic expense',
        voided: true,
      },
    ],
  };
  const { index, units } = splitHouseholdLedger(ledger, () => crypto.randomUUID());
  const seal = (objectId: string, text: string, target = key.scope) =>
    cipher.seal(
      dataKey,
      {
        key: { ...key, scope: target },
        target,
        objectId,
        kind: 'record',
        revision: 1,
        schemaVersion: 1,
        previousCheckpoint: null,
      },
      new TextEncoder().encode(text),
    );
  const root = await seal(householdLedgerObjectId, JSON.stringify(index));
  const futureRoot = await seal(householdLedgerObjectId, JSON.stringify({ ...index, version: 5 }));
  const [block] = units;
  const envelope = await seal(block.objectId, block.text);
  const cached = new Map([[block.objectId, envelope]]);
  const unit = vi.fn(async (objectId: string) => cached.get(objectId));
  const vault = {
    readTextEnvelope: async (encrypted: DataEnvelope) => {
      const decoded = await cipher.open(dataKey, encrypted.context, encrypted);

      return new TextDecoder().decode(decoded);
    },
  } as VaultSession;

  await expect(openHouseholdObject(binding, vault, unit, root)).resolves.toMatchObject({
    revision: 1,
    household: { ...ledger, version: 3 },
  });

  expect(unit).toHaveBeenCalledExactlyOnceWith(block.objectId);

  await expect(openHouseholdObject(binding, vault, unit, futureRoot)).rejects.toMatchObject({
    code: 'unsupported-version',
  });

  expect(unit).toHaveBeenCalledTimes(1);

  cached.delete(block.objectId);

  await expect(openHouseholdObject(binding, vault, unit, root)).rejects.toMatchObject({ code: 'corrupt' });

  const wrongId = await seal(crypto.randomUUID(), block.text);

  cached.set(block.objectId, wrongId);

  await expect(openHouseholdObject(binding, vault, unit, root)).rejects.toMatchObject({ code: 'corrupt' });

  const otherScope = vaultLocalKey({
    product: 'synthetic-example',
    tenantId: crypto.randomUUID(),
    scopeId: crypto.randomUUID(),
  }).scope;

  const wrongScope = await seal(block.objectId, block.text, otherScope);

  cached.set(block.objectId, wrongScope);

  await expect(openHouseholdObject(binding, vault, unit, root)).rejects.toMatchObject({ code: 'corrupt' });
});
