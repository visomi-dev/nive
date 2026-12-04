import { z } from 'zod';
import {
  type exampleWorkspacePageSchema,
  keyDomainSchema,
  membershipLogSchema,
  productPolicySchema,
  dataAad,
  VaultError,
  syntheticHybridPolicy,
  exampleWorkspaceTargetSchema,
  exampleVaultTargetSchema,
  type KeyDomain,
  type WrappingContext,
  type DataEnvelope,
} from '@visomi-stack/shared-db';

export const vaultTargetSchema = exampleVaultTargetSchema;
export type VaultTarget = z.infer<typeof vaultTargetSchema>;

export const scopeSchema = exampleWorkspaceTargetSchema;
export type VaultWorkspacePage = z.infer<typeof exampleWorkspacePageSchema>;

export const personalLedgerObjectId = '8d1d93a7-0c32-4cea-9e21-729ba9e87cc1';

export function readVaultTarget(params: Pick<URLSearchParams, 'get' | 'has'>): VaultTarget | null {
  return params.has('tenantId')
    ? vaultTargetSchema.parse({
        tenantId: params.get('tenantId'),
        scopeId: params.get('scopeId'),
        objectId: params.get('objectId'),
      })
    : null;
}

export function vaultPrivatePath(target: VaultTarget): string {
  return `/tenants/${target.tenantId}/scopes/${target.scopeId}/domains/private-resources`;
}

export function vaultReviewParams({
  tenantId,
  scopeId,
  requestId,
}: Pick<VaultTarget, 'tenantId' | 'scopeId'> & {
  requestId: string;
}) {
  // Pairing is scoped to the vault and uses a stable review URL.
  return { sample: 'vault-backup', tenantId, scopeId, objectId: scopeId, requestId };
}

export const vaultProfileSchema = z.strictObject({
  policy: productPolicySchema,
  origin: z.url(),
  rpId: z.string().min(1).max(253),
  objectBackups: z.literal(true).optional(),
});

export function readVaultProfile(raw: unknown, origin: string | undefined) {
  const profile = vaultProfileSchema.parse(raw);

  if (JSON.stringify(profile.policy) !== JSON.stringify(syntheticHybridPolicy) || profile.origin !== origin) {
    throw new VaultError('unavailable');
  }

  return profile;
}

export const rosterSchema = z.object({
  key: keyDomainSchema,
  epoch: z.number().int().positive(),
  phase: z.enum(['ready', 'rotating']),
  objectBackup: z.literal(true).optional(),
  membership: membershipLogSchema,
  history: z.array(z.number().int().positive()).max(66).optional(),
  devices: z.array(
    z.object({
      id: z.uuid(),
      ownerId: z.uuid(),
      signing: z.string(),
      encryption: z.string(),
      revokedAt: z.string().nullable(),
      removalRequested: z.boolean().optional(),
      approvedAt: z.iso.datetime().optional(),
    }),
  ),
});

export function validateVaultEnvelope(binding: WrappingContext | undefined, envelope: DataEnvelope): void {
  if (envelope.context.schemaVersion !== 1 || !['record', 'tombstone'].includes(envelope.context.kind)) {
    throw new VaultError('unsupported-version');
  }

  if (
    !binding ||
    envelope.context.key.generation > binding.key.generation ||
    dataAad({
      ...envelope.context,
      key: { ...binding.key, generation: envelope.context.key.generation },
      target: binding.key.scope,
    }) !== dataAad(envelope.context)
  ) {
    throw new VaultError('corrupt');
  }
}

export function vaultLocalKey(target: { tenantId: string; scopeId: string }): Omit<KeyDomain, 'generation'> {
  return {
    product: syntheticHybridPolicy.product,
    domain: 'private-resources',
    scope: { kind: 'resource', tenantId: target.tenantId, groupId: null, resourceId: target.scopeId },
  };
}
