import { expect, it, vi } from 'vitest';

import type { VaultSession } from '../shared/vault/vault-session';

import { openPersonalLedgerBlocks } from './personal-ledger-replica';

it('reports a future Personal index version through the update path without reading a block', async () => {
  const current = vi.fn();
  const access = { current } as unknown as Parameters<typeof openPersonalLedgerBlocks>[1];
  const text = JSON.stringify({ version: 7, accounts: [], budgets: [], blocks: [] });

  await expect(
    openPersonalLedgerBlocks({ text, revision: 1 }, access, {} as VaultSession, undefined, undefined),
  ).rejects.toMatchObject({ code: 'unsupported-version' });

  expect(current).not.toHaveBeenCalled();
});
