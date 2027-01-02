import { vaultSchema } from '@visomi-stack/backend-db';
import { legacyVaultProduct } from '@visomi-stack/shared-db';
import { and, asc, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';

import { requireProductAware } from '../db/vault-product';

import type { Access, SessionActor } from './service';

const { keyChallenges, keyScopes } = vaultSchema;

export async function listVaultWorkspaces(
  access: Access,
  actor: SessionActor,
  { after, limit, includeDeleting }: { after?: string; limit: number; includeDeleting?: string },
) {
  return access.withAccount(actor, async (tx) => {
    const rows = await access
      .vaultWorkspaces(tx, actor.principal.id, {
        after,
        includeDeleting: includeDeleting === 'true',
        legacyOnly: actor.productAware === false,
      })
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const pending = await access.pendingVault(tx, actor.principal.id, 'personal');

    if (actor.productAware === false && page.length === 0 && !after) {
      const [incompatible] = await access
        .vaultWorkspaces(tx, actor.principal.id, {
          includeDeleting: includeDeleting === 'true',
          requiresUpdate: true,
        })
        .limit(1);

      requireProductAware(
        incompatible?.product ?? pending[0]?.product ?? legacyVaultProduct,
        false,
        actor.principal.method !== 'local-agent',
      );
    }

    return {
      items: page.map(({ product, ...item }) => ({
        ...item,
        createdAt: item.createdAt.toISOString(),
        ...(actor.productAware ? { product } : {}),
      })),
      next: rows.length > limit ? page.at(-1)!.scopeId : null,
      pendingSetup: pending.some(({ product }) => actor.productAware !== false || product === legacyVaultProduct),
    };
  });
}

export async function listVaultPairings(access: Access, actor: SessionActor) {
  return access.withAccount(actor, async (tx) => {
    const workspaces = access
      .vaultWorkspaces(tx, actor.principal.id, { legacyOnly: !actor.productAware })
      .as('pairing_workspaces');

    const rows = await tx
      .select({
        tenantId: keyChallenges.tenantId,
        scopeId: keyChallenges.scopeId,
        objectId: sql<string>`coalesce(${workspaces.objectId}, ${keyChallenges.scopeId})`,
        requestId: keyChallenges.id,
        kind: workspaces.kind,
        product: workspaces.product,
      })
      .from(keyChallenges)
      .innerJoin(
        workspaces,
        and(eq(workspaces.tenantId, keyChallenges.tenantId), eq(workspaces.scopeId, keyChallenges.scopeId)),
      )
      .innerJoin(
        keyScopes,
        and(
          eq(keyScopes.tenantId, keyChallenges.tenantId),
          eq(keyScopes.scopeId, keyChallenges.scopeId),
          eq(keyScopes.domain, keyChallenges.domain),
        ),
      )
      .where(
        and(
          eq(keyChallenges.ownerId, actor.principal.id),
          or(eq(workspaces.owner, true), eq(workspaces.kind, 'family')),
          eq(keyChallenges.domain, 'private-resources'),
          eq(keyScopes.phase, 'ready'),
          isNull(keyChallenges.consumedAt),
          gt(keyChallenges.expiresAt, new Date()),
          sql`${keyChallenges.value} ? 'proof'`,
          sql`${keyChallenges.value}->'key'->>'generation' = ${keyScopes.generation}::text`,
        ),
      )
      .orderBy(desc(keyChallenges.expiresAt), asc(keyChallenges.id))
      .limit(32);

    return rows.map(({ product, ...item }) => ({ ...item, ...(actor.productAware ? { product } : {}) }));
  });
}
