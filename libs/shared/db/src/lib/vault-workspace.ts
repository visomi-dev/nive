import { z } from 'zod';

import { keyDomainSchema, type KeyDomain } from './crypto-contract';
import { membershipLogSchema } from './membership';
import { syntheticHybridPolicy } from './example';

export const rosterSchema = z.object({
  key: keyDomainSchema,
  epoch: z.number().int().positive(),
  phase: z.enum(['ready', 'rotating']),
  objectBackup: z.literal(true).optional(),
  household: z.literal(true).optional(),
  householdBlocks: z.boolean().optional(),
  householdAccounts: z.literal(true).optional(),
  membership: membershipLogSchema,
  history: z.array(z.number().int().positive()).max(66).optional(),
  devices: z.array(
    z.object({
      id: z.uuid(),
      ownerId: z.uuid(),
      signing: z.string(),
      encryption: z.string(),
      localAgent: z.boolean().optional(),
      revokedAt: z.string().nullable(),
      removalRequested: z.boolean().optional(),
      approvedAt: z.iso.datetime().optional(),
      recoveryCopyAvailable: z.literal(true).optional(),
    }),
  ),
});

export function vaultLocalKey(target: { tenantId: string; scopeId: string }): Omit<KeyDomain, 'generation'> {
  return {
    product: syntheticHybridPolicy.product,
    domain: 'private-resources',
    scope: { kind: 'resource', tenantId: target.tenantId, groupId: null, resourceId: target.scopeId },
  };
}
