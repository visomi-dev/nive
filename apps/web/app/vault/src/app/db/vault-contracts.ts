import type { PersonalLedgerLayout } from '@nive/finance';
import type { HouseholdLedger, HouseholdLedgerLayout } from '@nive/household';
import { z } from 'zod';
import {
  type exampleWorkspacePageSchema,
  type VaultWorkspaceKind,
  productPolicySchema,
  VaultError,
  syntheticHybridPolicy,
  exampleWorkspaceTargetSchema,
  exampleVaultTargetSchema,
} from '@visomi-stack/shared-db';

export const vaultTargetSchema = exampleVaultTargetSchema;
export type VaultTarget = z.infer<typeof vaultTargetSchema>;

export type VaultObject = {
  text: string | null;
  revision: number;
  draft?: string;
  layout?: PersonalLedgerLayout;
  household?: HouseholdLedger;
  householdLayout?: HouseholdLedgerLayout;
};

export const scopeSchema = exampleWorkspaceTargetSchema;
export type VaultWorkspacePage = z.infer<typeof exampleWorkspacePageSchema>;

export { personalLedgerObjectId } from '@nive/finance';

export function readVaultTarget(params: Pick<URLSearchParams, 'get' | 'has'>): VaultTarget | null {
  return params.has('tenantId')
    ? vaultTargetSchema.parse({
        tenantId: params.get('tenantId'),
        scopeId: params.get('scopeId'),
        objectId: params.get('objectId'),
      })
    : null;
}

export function vaultPrivatePath(target: Pick<VaultTarget, 'tenantId' | 'scopeId'>): string {
  return `/tenants/${target.tenantId}/scopes/${target.scopeId}/domains/private-resources`;
}

export function vaultHouseholdPath(target: Pick<VaultTarget, 'tenantId' | 'scopeId'>): string {
  return `${vaultPrivatePath(target)}/devices/household`;
}

export function vaultReviewParams({
  tenantId,
  scopeId,
  requestId,
  kind,
}: Pick<VaultTarget, 'tenantId' | 'scopeId'> & {
  requestId: string;
  kind?: VaultWorkspaceKind;
}) {
  // Pairing is scoped to the vault and uses a stable review URL.
  return {
    sample: 'vault-backup',
    tenantId,
    scopeId,
    objectId: scopeId,
    requestId,
    ...(kind === 'family' ? { kind } : {}),
  };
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

export { rosterSchema, vaultLocalKey } from '@visomi-stack/shared-db';
export { validateVaultEnvelope } from '@visomi-stack/web-frontend-db';

export class HouseholdSaveDeferred extends Error {
  constructor(
    readonly phase: 'stage' | 'publish',
    cause: unknown,
  ) {
    super('household_save_deferred', { cause });
  }
}
