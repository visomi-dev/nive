import type { BackupObjects, DatabaseResource } from '@visomi-stack/backend-db';
import type { Observability } from '@visomi-stack/web-backend-shared';

import type { ApiModule } from './api-module';

export const inactiveHistoryCleanup = { stop: async () => undefined };

export function gatewayHistoryCleanup(
  api: ApiModule,
  database: DatabaseResource | undefined,
  objects: BackupObjects | undefined,
  observability: Observability,
  value = process.env['VAULT_HISTORY_CLEANUP'] ?? 'off',
) {
  if (value === 'off') {
    return inactiveHistoryCleanup;
  }

  if (value !== 'on') {
    throw new Error('VAULT_HISTORY_CLEANUP must be off or on');
  }

  const runner = api.startVaultHistoryCleanup?.(true, database, objects, (counts) => {
    observability.vaultHistoryCleanup?.(counts);
  });

  if (!runner) {
    throw new Error('vault_history_cleanup_unavailable');
  }

  return runner;
}
