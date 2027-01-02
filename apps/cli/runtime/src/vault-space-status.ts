import {
  shouldWarnVaultSpace,
  vaultSpacePercent,
  vaultSpaceUsageBody,
  vaultSpaceUsageResponseSchema,
  vaultSpaceUsageVersion,
} from '@visomi-stack/shared-db';
import { signSyncRequest } from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

import type { RuntimeCustody } from './vault-custody';
import { vaultPath, type VaultHttp } from './vault-http';
import type { Enrollment } from './vault-storage';

export const spaceReadBudgetMs = 350;
export const vaultSpaceStatusFields = {
  space: z.strictObject({ usedBytes: z.int().nonnegative(), limitBytes: z.int().positive() }).optional(),
  spaceWarning: z.string().optional(),
};

export async function readVaultSpaceStatus(
  api: VaultHttp,
  custody: RuntimeCustody,
  { binding, anchor }: Pick<Enrollment, 'binding' | 'anchor'>,
  signal: AbortSignal,
) {
  try {
    const version = vaultSpaceUsageVersion;
    const authorization = await signSyncRequest(
      { crypto, binding, custody: custody.device },
      anchor.epoch,
      vaultSpaceUsageBody(version, api.csrf),
      () => signal.throwIfAborted(),
    );
    const path = `${vaultPath(binding.key)}/space-usage`;
    const payload = await api.request(path, signal, { version, authorization });
    const usage = vaultSpaceUsageResponseSchema.parse(payload);

    if ('usedBytes' in usage) {
      const { usedBytes, limitBytes } = usage;

      return {
        space: { usedBytes, limitBytes },
        ...(shouldWarnVaultSpace(usage) && {
          spaceWarning: `Your vault is ${vaultSpacePercent(usage)}% full. You can still see your data. Changes that need more space than you have left won’t save.`,
        }),
      };
    }
  } catch {
    // An unavailable usage read leaves status available.
  }

  return {};
}
