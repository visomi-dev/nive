import { expect, it } from 'vitest';

import { storage, user } from '../../tests/support/auth-state';

import { requirePersonalVaultBackup } from './passkey-removal';

it('requires an active stored backup for every initialized Personal vault', async () => {
  const first = { tenantId: 'synthetic-first-tenant', scopeId: 'synthetic-first-scope' };
  const second = { tenantId: 'synthetic-second-tenant', scopeId: 'synthetic-second-scope' };
  const backedUp = [{ id: 'synthetic-backup' }];

  await expect(requirePersonalVaultBackup(storage([[first, second], backedUp, []]).tx, user.id)).rejects.toMatchObject({
    status: 409,
    code: 'vault_backup_required',
    body: second,
  });

  await expect(
    requirePersonalVaultBackup(storage([[first, second], backedUp, backedUp]).tx, user.id),
  ).resolves.toBeUndefined();
});
