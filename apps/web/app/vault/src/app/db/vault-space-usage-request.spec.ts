import { signal } from '@angular/core';
import { encodeBytes } from '@visomi-stack/web-frontend-db';
import { vaultProductHeader, vaultProductProtocol, vaultLocalKey } from '@visomi-stack/shared-db';

import { readVaultSpaceUsage } from './vault-space-usage-request';

it.each([
  [200, { usedBytes: 840, limitBytes: 1000, historyCleanupEnabled: true }],
  [200, { enabled: false }],
  [404, undefined],
  [503, undefined],
])('sends the signed usage read once and handles HTTP %s', async (status, body) => {
  const path = '/tenants/tenant/scopes/scope/domains/private-resources';
  const key = { ...vaultLocalKey({ tenantId: 'tenant', scopeId: 'scope', product: 'nive' }), generation: 1 };
  const binding = { key, deviceId: 'test-device' } as Parameters<typeof readVaultSpaceUsage>[0]['binding'];
  const proof = { deviceId: binding.deviceId };
  const custody = { ready: true, sign: vi.fn().mockResolvedValue(proof) };
  const fetch = vi.fn().mockResolvedValue({ ok: status === 200, json: async () => body });
  const lifetime = new AbortController().signal;
  const session = { token: vi.fn().mockResolvedValue('test-csrf'), cancellation: signal(lifetime) };
  const access = { binding, custody, view: { crypto, fetch }, signal: lifetime };

  await expect(readVaultSpaceUsage(access, session, { key, epoch: 4 }, path, lifetime)).resolves.toEqual(body);

  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('["vault-space-usage",1,"test-csrf"]'));

  expect(custody.sign).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      epoch: 4,
      bodyHash: encodeBytes(new Uint8Array(hash)),
    }),
  );

  expect(session.token).toHaveBeenCalledOnce();

  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `/api/vault${path}/space-usage`,
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ 'X-CSRF-Token': 'test-csrf', [vaultProductHeader]: vaultProductProtocol }),
      body: JSON.stringify({ version: 1, authorization: proof }),
      signal: expect.any(AbortSignal),
    }),
  );
});
