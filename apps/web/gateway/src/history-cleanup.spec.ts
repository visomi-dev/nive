import type { Observability } from '@visomi-stack/web-backend-shared';
import { expect, it, vi } from 'vitest';

import type { ApiModule } from './api-module';
import { gatewayHistoryCleanup } from './history-cleanup';

it('starts nothing when unset or off and rejects unsupported startup configuration', async () => {
  const startVaultHistoryCleanup = vi.fn();
  const api = { startVaultHistoryCleanup } as unknown as ApiModule;
  const observability = {} as Observability;

  try {
    vi.stubEnv('VAULT_HISTORY_CLEANUP', undefined);

    await gatewayHistoryCleanup(api, undefined, undefined, observability).stop();

    vi.stubEnv('VAULT_HISTORY_CLEANUP', 'off');

    await gatewayHistoryCleanup(api, undefined, undefined, observability).stop();

    expect(startVaultHistoryCleanup).not.toHaveBeenCalled();
    expect(() => gatewayHistoryCleanup(api, undefined, undefined, observability, '')).toThrow(
      'VAULT_HISTORY_CLEANUP must be off or on',
    );
    expect(() => gatewayHistoryCleanup({} as ApiModule, undefined, undefined, observability, 'on')).toThrow(
      'vault_history_cleanup_unavailable',
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it('returns the running API owner and forwards its controlled report', async () => {
  const counts = { scopes: 1, events: 2, tombstones: 3, objects: 4, failures: 0, durationMs: 8 };
  const stop = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const startVaultHistoryCleanup: NonNullable<ApiModule['startVaultHistoryCleanup']> = (
    enabled,
    _db,
    _objects,
    report,
  ) => {
    expect(enabled).toBe(true);
    report(counts);

    return { stop };
  };
  const api = { startVaultHistoryCleanup } as ApiModule;
  const vaultHistoryCleanup = vi.fn();
  const observability = { vaultHistoryCleanup } as unknown as Observability;

  await gatewayHistoryCleanup(api, undefined, undefined, observability, 'on').stop();

  expect(stop).toHaveBeenCalledOnce();
  expect(vaultHistoryCleanup).toHaveBeenCalledExactlyOnceWith(counts);

  await gatewayHistoryCleanup(api, undefined, undefined, {} as Observability, 'on').stop();
});
