import { persistenceSchema, productPolicyHash } from '@visomi-stack/backend-db';
import {
  legacyVaultProduct,
  vaultPolicy,
  vaultProductHeader,
  vaultProductProtocol,
  vaultProductSchema,
  type VaultProduct,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import type { Request } from 'express';

import type { Transaction } from '../auth/shared/identity';

// Change the default here after the device rollout. Tenant rows determine all subsequent use.
export const newVaultProduct: VaultProduct = legacyVaultProduct;

export const retainedVaultPolicy = 'vault-migration:retained';
export const frozenVaultPolicy = 'vault-migration:frozen';

export async function requireUnfrozenVaults(tx: Transaction, userId: string, internalCreation = false): Promise<void> {
  if (internalCreation) {
    return;
  }

  const { memberships, tenants } = persistenceSchema;
  const [frozen] = await tx
    .select({ id: tenants.id })
    .from(tenants)
    .innerJoin(memberships, eq(tenants.id, memberships.tenantId))
    .where(
      and(
        eq(memberships.userId, userId),
        eq(memberships.owner, true),
        isNull(memberships.revokedAt),
        eq(tenants.policyHash, frozenVaultPolicy),
      ),
    )
    .limit(1);

  if (frozen) {
    throw new HttpError(425, 'policy_migration_required');
  }
}

export function requireVaultPolicy(hash: string, expected: string): void {
  if (hash === expected) {
    return;
  }

  if (hash === retainedVaultPolicy) {
    throw new HttpError(425, 'vault_migration_retained');
  }

  throw new HttpError(hash === frozenVaultPolicy ? 425 : 409, 'policy_migration_required');
}

export const vaultPolicies = vaultProductSchema.options.map((product) => ({
  product,
  hash: productPolicyHash(vaultPolicy(product)),
}));

export function matchingVaultPolicies(policies: typeof vaultPolicies, requiresUpdate = false, includeFrozen = false) {
  const { tenants } = persistenceSchema;
  const supported = policies.filter(({ product }) => !requiresUpdate || product !== legacyVaultProduct);
  const matches = supported.map(({ product, hash }) => and(eq(tenants.product, product), eq(tenants.policyHash, hash)));

  if (includeFrozen && supported.some(({ product }) => product === legacyVaultProduct)) {
    matches.push(and(eq(tenants.product, legacyVaultProduct), eq(tenants.policyHash, frozenVaultPolicy)));
  }

  return matches.length ? or(...matches) : sql`false`;
}

export function productAware(request: Request): boolean {
  return request.get(vaultProductHeader) === vaultProductProtocol;
}

export function requireProductAware(product: string, aware: boolean | undefined, browser = false): void {
  if (product !== legacyVaultProduct && aware === false) {
    refuseProductMismatch(browser);
  }
}

export function refuseProductMismatch(browser: boolean): never {
  // Released clients retain a queued batch on 425 and already display these update codes.
  throw new HttpError(425, browser ? 'unsupported-version' : 'sync_protocol_unsupported');
}
