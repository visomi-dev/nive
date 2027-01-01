import { z } from 'zod';

import { parseProductPolicy } from './policy';
import { vaultProductSchema, vaultWireProductSchema, type VaultProduct } from './vault-product';

export const vaultWorkspaceKindSchema = z.enum(['personal', 'family']);
export type VaultWorkspaceKind = z.infer<typeof vaultWorkspaceKindSchema>;

export const exampleWorkspaceTargetSchema = z.strictObject({ tenantId: z.uuid(), scopeId: z.uuid() });
export const exampleVaultTargetSchema = exampleWorkspaceTargetSchema.extend({ objectId: z.uuid() });
export const exampleVaultPairingLinkSchema = exampleVaultTargetSchema.extend({
  requestId: z.uuid(),
  kind: vaultWorkspaceKindSchema.optional(),
});
export const exampleVaultPairingListSchema = z.array(exampleVaultPairingLinkSchema).max(32);
export const exampleWorkspacePageSchema = z.strictObject({
  items: z.array(
    exampleWorkspaceTargetSchema.extend({
      createdAt: z.iso.datetime(),
      owner: z.boolean(),
      kind: vaultWorkspaceKindSchema,
      objectId: z.uuid().nullable().optional(),
      deletingBackup: z.boolean().optional(),
    }),
  ),
  next: z.uuid().nullable(),
});
export const exampleVaultWorkspacePageSchema = exampleWorkspacePageSchema.extend({
  pendingSetup: z.boolean().optional(),
});

export const vaultWorkspaceTargetSchema = exampleWorkspaceTargetSchema.extend({ product: vaultProductSchema });
export const vaultWorkspaceResponseSchema = vaultWorkspaceTargetSchema.extend({ product: vaultWireProductSchema });
export type VaultWorkspaceTarget = z.infer<typeof vaultWorkspaceTargetSchema>;
export const vaultObjectTargetSchema = vaultWorkspaceTargetSchema.extend({ objectId: z.uuid() });
export const vaultPairingLinksSchema = z
  .array(exampleVaultPairingLinkSchema.extend({ product: vaultWireProductSchema }))
  .max(32);
export const vaultWorkspacePageSchema = exampleVaultWorkspacePageSchema.extend({
  items: z.array(exampleWorkspacePageSchema.shape.items.element.extend({ product: vaultWireProductSchema })),
});

/** The tenant's persisted identity includes its product and this manifest's domains. */
export const vaultPolicy = (product: VaultProduct) =>
  parseProductPolicy({
    version: 1,
    product: vaultProductSchema.parse(product),
    mode: 'hybrid',
    identity: { location: 'cloud', readers: 'server-authorized' },
    domains: [
      {
        domain: 'operations',
        classification: 'internal',
        location: 'cloud',
        readers: 'server-authorized',
        keyScope: 'none',
        recovery: 'server-managed',
        authorization: {
          identity: 'verified-cloud-session',
          default: 'deny',
          scope: 'resource',
          recordRules: 'domain-required',
        },
        visibleMetadata: ['tenant-id', 'resource-id', 'object-id', 'revision'],
        retention: {
          activeDays: 90,
          deletionGraceDays: 0,
          cloudBackupDays: 30,
          tombstoneDays: 30,
          offlineWindowDays: 0,
        },
        quotas: { maxUnitBytes: 32768, maxScopeBytes: 67108864, maxUnits: 10000 },
        serverProcessing: { search: true, analytics: false, ai: false, jobs: false },
      },
      {
        domain: 'private-resources',
        classification: 'restricted',
        location: 'synchronized',
        readers: 'client-keys-only',
        keyScope: 'resource',
        recovery: 'none',
        objectBackedRecovery: 'user-held-recovery-key',
        authorization: {
          identity: 'verified-cloud-session',
          default: 'deny',
          scope: 'resource',
          recordRules: 'inherit',
        },
        visibleMetadata: [
          'tenant-id',
          'resource-id',
          'object-id',
          'revision',
          'generation',
          'schema-version',
          'tombstone',
          'checkpoint',
          'ciphertext-bytes',
          'device-id',
          'recipient-id',
          'timestamp',
          'group-id',
          'public-key',
          'enrollment-challenge',
          'operation-id',
          'authorization-epoch',
          'unit-kind',
        ],
        retention: {
          activeDays: null,
          deletionGraceDays: 0,
          cloudBackupDays: 30,
          tombstoneDays: 30,
          offlineWindowDays: 30,
        },
        quotas: { maxUnitBytes: 1048576, maxScopeBytes: 67108864, maxUnits: 10000 },
        serverProcessing: { search: false, analytics: false, ai: false, jobs: false },
      },
    ],
  });
