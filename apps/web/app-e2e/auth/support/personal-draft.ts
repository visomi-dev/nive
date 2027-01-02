import { personalLedgerObjectId } from '@nive/finance';
import type { Page } from '@playwright/test';
import { dataEnvelopeSchema } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { expect } from './fixtures';
import { encryptedLedger } from './sync-retry';

type Store = Awaited<ReturnType<typeof encryptedLedger>>[number];
const draftKey = z.tuple([z.string(), z.uuid(), z.literal(personalLedgerObjectId)]);

export async function expectEmptyPersonalOutbox(page: Page) {
  await expect
    .poll(async () => {
      const stores = await encryptedLedger(page, 'visomi-sync:');

      return stores.find(({ store }) => store === 'outbox')?.keys.length;
    })
    .toBe(0);
}

export function expectPersonalDraft(outbox: Store | undefined, plaintext: readonly string[]) {
  expect(outbox?.store).toBe('outbox');

  const { keys, values } = outbox!;
  const primary = keys.flatMap((key, index) => {
    if (typeof key !== 'string' || !key.startsWith('["local-draft",')) {
      return [];
    }

    const [, inner] = z.tuple([z.literal('local-draft'), z.string()]).parse(JSON.parse(key));
    const parsed = draftKey.safeParse(JSON.parse(inner));

    return parsed.success ? [{ index, scope: parsed.data }] : [];
  });

  expect(primary.map(({ index }) => index)).toHaveLength(1);

  const [{ index, scope }] = primary;
  const copyKey = JSON.stringify(['local-draft', JSON.stringify([...scope, 'kept-change-v1'])]);
  const copyIndex = keys.findIndex((key) => key === copyKey);

  expect(copyIndex).toBeGreaterThanOrEqual(0);
  expect(keys.map((_key, entry) => entry === index || entry === copyIndex)).toEqual([true, true]);
  expect(values.length === keys.length).toBe(true);

  const draft = dataEnvelopeSchema.parse(values[index]);
  const copy = dataEnvelopeSchema.parse(values[copyIndex]);

  expect(draft.context.objectId).toBe(personalLedgerObjectId);
  expect(draft.context.schemaVersion).toBe(2);
  expect(draft.context.key.domain).toBe('device-custody');
  expect(draft.context.key.scope.kind === 'resource' && draft.context.key.scope.resourceId === scope[1]).toBe(true);
  expect(JSON.stringify(copy.context) === JSON.stringify(draft.context)).toBe(true);
  expect(draft.algorithm).toBe('A256GCM');
  expect(copy.algorithm).toBe('A256GCM');
  expect(copy.ciphertext === draft.ciphertext).toBe(false);
  expect(copy.nonce === draft.nonce).toBe(false);

  const persisted = JSON.stringify(values);

  for (const secret of plaintext) {
    expect(persisted.includes(secret), 'The draft rows contain ciphertext').toBe(false);
  }

  return { draft, copy };
}
