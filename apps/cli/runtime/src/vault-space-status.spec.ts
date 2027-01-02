import { encodeBytes } from '@visomi-stack/web-frontend-db';
import { vaultLocalKey } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { readVaultSpaceStatus } from './vault-space-status';
import { VaultHttpError, vaultPath, type VaultHttp } from './vault-http';
import type { RuntimeCustody } from './vault-custody';
import type { Enrollment } from './vault-storage';

const usage = (usedBytes: number) => ({ usedBytes, limitBytes: 1000, historyCleanupEnabled: true });

it.each([
  ['personal', usage(800), '80%', 800],
  ['household', usage(841), '84%', 841],
  ['personal', usage(799), undefined, 799],
  ['household', usage(999), '99%', 999],
  ['personal', { enabled: false }, undefined, undefined],
  ['personal', new VaultHttpError(404), undefined, undefined],
  ['household', new VaultHttpError(429), undefined, undefined],
  ['household', new TypeError('offline'), undefined, undefined],
  ['personal', { usedBytes: '841' }, undefined, undefined],
])('uses the signed %s usage read for %o', async (scope, response, percent, usedBytes) => {
  const key = { ...vaultLocalKey({ tenantId: 'tenant', scopeId: scope, product: 'nive' }), generation: 1 };
  const binding = { key, deviceId: 'test-device' } as Enrollment['binding'];
  const anchor = { epoch: 6, checkpoint: '0'.repeat(64) };
  const request = vi.fn().mockImplementation(async () => {
    if (response instanceof Error) {
      throw response;
    }

    return response;
  });
  const api = { request, csrf: 'test-csrf' } as unknown as VaultHttp;
  const sign = vi.fn().mockResolvedValue({ deviceId: binding.deviceId });
  const custody = { device: { sign } } as unknown as RuntimeCustody;
  const signal = new AbortController().signal;
  const result = await readVaultSpaceStatus(api, custody, { binding, anchor }, signal);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('["vault-space-usage",1,"test-csrf"]'));

  expect(sign).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      epoch: 6,
      bodyHash: encodeBytes(new Uint8Array(hash)),
    }),
  );
  expect(request).toHaveBeenCalledExactlyOnceWith(`${vaultPath(key)}/space-usage`, signal, {
    authorization: { deviceId: binding.deviceId },
    version: 1,
  });
  expect(result).toEqual(
    usedBytes === undefined
      ? {}
      : {
          space: { usedBytes, limitBytes: 1000 },
          ...(percent && { spaceWarning: expect.stringContaining(percent) }),
        },
  );
});

it('drops an optional read whose deadline has elapsed before sending', async () => {
  const request = vi.fn();
  const api = { request, csrf: 'test-csrf' } as unknown as VaultHttp;
  const custody = { device: { sign: vi.fn() } } as unknown as RuntimeCustody;
  const binding = {} as Enrollment['binding'];

  await expect(
    readVaultSpaceStatus(api, custody, { binding, anchor: { epoch: 1, checkpoint: '' } }, AbortSignal.abort()),
  ).resolves.toEqual({});

  expect(request).not.toHaveBeenCalled();
});
