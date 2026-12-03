import { z } from 'zod';
import {
  type exampleWorkspacePageSchema,
  keyDomainSchema,
  membershipLogSchema,
  deviceChallengeSchema,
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

export const exampleTargetSchema = exampleVaultTargetSchema;
export type ExampleTarget = z.infer<typeof exampleTargetSchema>;

export const scopeSchema = exampleWorkspaceTargetSchema;
export type ExampleWorkspacePage = z.infer<typeof exampleWorkspacePageSchema>;
export const cloudSchema = z.object({
  items: z.array(
    z.object({ id: z.uuid(), title: z.string(), body: z.string(), revision: z.number().int().positive() }),
  ),
});

export function readExampleTarget(params: Pick<URLSearchParams, 'get' | 'has'>): ExampleTarget | null {
  return params.has('tenantId')
    ? exampleTargetSchema.parse({
        tenantId: params.get('tenantId'),
        scopeId: params.get('scopeId'),
        objectId: params.get('objectId'),
      })
    : null;
}

export function exampleRecordsPath(target: ExampleTarget): string {
  return `/tenants/${target.tenantId}/scopes/${target.scopeId}/domains/operations/records`;
}

export function examplePrivatePath(target: ExampleTarget): string {
  return `/tenants/${target.tenantId}/scopes/${target.scopeId}/domains/private-resources`;
}

export function vaultReviewParams({
  tenantId,
  scopeId,
  requestId,
}: Pick<ExampleTarget, 'tenantId' | 'scopeId'> & {
  requestId: string;
}) {
  // Pairing is scoped to the vault. Use its default note so both links stay stable as other notes are edited.
  return { sample: 'vault-backup', tenantId, scopeId, objectId: scopeId, requestId };
}

export const exampleProfileSchema = z.strictObject({
  policy: productPolicySchema,
  origin: z.url(),
  rpId: z.string().min(1).max(253),
  objectBackups: z.literal(true).optional(),
  hybridHarness: z.literal(true).optional(),
});

export function readExampleProfile(raw: unknown, origin: string | undefined) {
  const profile = exampleProfileSchema.parse(raw);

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
  membership: membershipLogSchema.optional(),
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
      legacyChallenge: deviceChallengeSchema.optional(),
    }),
  ),
});

export function validateExampleEnvelope(binding: WrappingContext | undefined, envelope: DataEnvelope): void {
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

export function exampleLocalKey(target: { tenantId: string; scopeId: string }): Omit<KeyDomain, 'generation'> {
  return {
    product: syntheticHybridPolicy.product,
    domain: 'private-resources',
    scope: { kind: 'resource', tenantId: target.tenantId, groupId: null, resourceId: target.scopeId },
  };
}
