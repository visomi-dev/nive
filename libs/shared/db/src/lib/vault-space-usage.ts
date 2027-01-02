import { z } from 'zod';

import { deviceActionSchema } from './device-contract';

export const vaultSpaceUsageRoute = '/tenants/:tenantId/scopes/:scopeId/domains/private-resources/space-usage';
export const vaultSpaceUsageVersion = 1;

export const vaultSpaceUsageRequestSchema = z.strictObject({
  version: z.literal(vaultSpaceUsageVersion),
  authorization: deviceActionSchema,
});

export const vaultSpaceUsageResponseSchema = z.union([
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({
    usedBytes: z.number().int().nonnegative(),
    limitBytes: z.number().int().positive(),
    historyCleanupEnabled: z.boolean(),
  }),
]);

export type VaultSpaceUsage = z.infer<typeof vaultSpaceUsageResponseSchema>;

export function vaultSpaceUsageBody(version: number, csrf: string) {
  return ['vault-space-usage', version, csrf];
}

export function shouldWarnVaultSpace(usage: VaultSpaceUsage): boolean {
  return 'usedBytes' in usage && usage.usedBytes * 5 >= usage.limitBytes * 4;
}

export function vaultSpacePercent({ usedBytes, limitBytes }: { usedBytes: number; limitBytes: number }): number {
  return usedBytes >= limitBytes ? 100 : Math.min(99, Math.round((usedBytes / limitBytes) * 100));
}
