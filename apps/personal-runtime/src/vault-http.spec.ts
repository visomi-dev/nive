import { expect, it, vi } from 'vitest';

import { AccountClient } from './account-client';
import type { AccountCredentials } from './account-credential';
import { VaultHttp } from './vault-http';

const origin = 'http://127.0.0.1:8080';
const accountId = '11111111-1111-4111-8111-111111111111';
const family = {
  tenantId: '22222222-2222-4222-8222-222222222222',
  scopeId: '33333333-3333-4333-8333-333333333333',
  owner: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  kind: 'family',
};
const legacy = {
  tenantId: '44444444-4444-4444-8444-444444444444',
  scopeId: '55555555-5555-4555-8555-555555555555',
  owner: true,
  createdAt: '2026-02-01T00:00:00.000Z',
};

async function runtime(signal: AbortSignal) {
  vi.spyOn(AccountClient.prototype, 'session').mockResolvedValueOnce({
    authenticated: true,
    access: 'full',
    method: 'local-agent',
    csrfToken: 'synthetic',
    user: { id: accountId, email: null },
  });
  const credentials = {
    read: async () => ({ credential: { credential: 'visomi.sid=s%3Asynthetic', origin, accountId } }),
  } as AccountCredentials;

  return VaultHttp.open(credentials, origin, signal);
}

it('ignores an older, deleting Family entry and finds legacy Personal on the next page', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const request = vi
    .spyOn(http, 'request')
    .mockResolvedValueOnce({ items: [{ ...family, deletingBackup: true }], next: family.scopeId })
    .mockResolvedValueOnce({ items: [legacy], next: null });

  await expect(http.workspace(signal)).resolves.toEqual({ tenantId: legacy.tenantId, scopeId: legacy.scopeId });

  expect(request).toHaveBeenCalledTimes(2);
});

it('reports missing or requests personal setup when the account only has a Family vault', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const target = { tenantId: legacy.tenantId, scopeId: legacy.scopeId };
  const request = vi
    .spyOn(http, 'request')
    .mockResolvedValueOnce({ items: [family], next: null })
    .mockResolvedValueOnce({ items: [family], next: null })
    .mockResolvedValueOnce(target);

  await expect(http.workspace(signal)).rejects.toThrow('vault_missing');

  await expect(http.workspace(signal, true)).resolves.toEqual(target);

  expect(request).toHaveBeenLastCalledWith('/workspaces/setup', signal, {});
});
