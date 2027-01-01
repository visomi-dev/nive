import { randomUUID } from 'node:crypto';

import { authSchema, productPolicyHash, persistenceSchema, vaultSchema, type Database } from '@visomi-stack/backend-db';
import {
  legacyVaultProduct,
  parseProductPolicy,
  vaultPolicy,
  vaultProductSchema,
  type PersistenceAction,
  type ProductPolicy,
  type VaultProduct,
  type VaultWorkspaceKind,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, desc, eq, exists, gt, inArray, isNull, notExists, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { z } from 'zod';

import { lockIdentity, requireFull, type Principal, type Transaction } from '../auth/shared/identity';
import { vaultRegistry } from '../db/vault-access';
import { validatePersistenceComposition } from '../db/composition';
import { newVaultProduct, requireProductAware, vaultPolicies } from '../db/vault-product';
import { householdOwner } from '../household/scope';

import { grantInputSchema, memberInputSchema, scopeInputSchema, targetSchema, type AccessTarget } from './contracts';

const { tenants, scopes, memberships, grants } = persistenceSchema;
const { opaqueUnits } = vaultSchema;

export type SessionActor = { sessionId: string; principal: Principal; productAware?: boolean };
export type ScopeAccess = {
  tx: Transaction;
  actor: SessionActor;
  target: AccessTarget;
  tenant: typeof tenants.$inferSelect;
  scope: typeof scopes.$inferSelect;
  ancestry: readonly (typeof scopes.$inferSelect)[];
  membership: typeof memberships.$inferSelect;
  actions: readonly PersistenceAction[];
};

async function scopeAncestry(tx: Transaction, target: AccessTarget) {
  const ancestry: (typeof scopes.$inferSelect)[] = [];
  let scopeId: string | null = target.scopeId;

  for (let depth = 0; scopeId && depth < 3; depth++) {
    const [scope] = await tx
      .select()
      .from(scopes)
      .where(and(eq(scopes.tenantId, target.tenantId), eq(scopes.id, scopeId)));

    if (!scope || ancestry.some((entry) => entry.id === scope.id)) {
      throw new HttpError(403, 'scope_access_denied');
    }

    ancestry.push(scope);
    scopeId = scope.parentId;
  }

  return ancestry;
}

export function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);

  if (!result.success) {
    throw new HttpError(400, 'request_invalid');
  }

  return result.data;
}

const actions: Record<string, readonly PersistenceAction[]> = {
  viewer: ['read'],
  editor: ['read', 'write', 'delete'],
  manager: ['read', 'write', 'share', 'delete'],
  blocked: [],
};

/** All authority checks and work share the caller's transaction and tenant lock. */
export class Access {
  private readonly manifest: ProductPolicy;

  constructor(
    private readonly database: Database,
    policy: ProductPolicy,
    readonly householdBlocks = false,
    readonly householdAccounts = false,
    private readonly policies = [
      { product: vaultProductSchema.parse(policy.product), hash: productPolicyHash(policy) },
    ],
  ) {
    this.manifest = parseProductPolicy(policy);
  }

  static vault(database: Database, householdBlocks = false, householdAccounts = false) {
    return new Access(
      database,
      validatePersistenceComposition(vaultPolicy(newVaultProduct)),
      householdBlocks,
      householdAccounts,
      vaultPolicies,
    );
  }

  get policy(): ProductPolicy {
    return parseProductPolicy(this.manifest);
  }

  createTenant(actor: SessionActor) {
    return this.withAccount(actor, (tx) => this.insertTenant(tx, actor.principal.id));
  }

  async startVault(
    actor: SessionActor,
    { additional = false, kind = 'personal' }: { additional?: boolean; kind?: VaultWorkspaceKind },
    creationProduct?: VaultProduct,
  ) {
    const product = vaultProductSchema.parse(creationProduct ?? this.manifest.product);

    return this.database.transaction(async (tx) => {
      // The account row lock is shared by setup and bootstrap, including requests from other sessions.
      await this.identity(tx, actor);

      const [pending] = await this.pendingVault(tx, actor.principal.id, kind, creationProduct);

      if (pending) {
        requireProductAware(pending.product, actor.productAware, actor.principal.method !== 'local-agent');

        return pending;
      }

      const [enrolled] = await this.vaultWorkspaces(tx, actor.principal.id, {
        includeDeleting: kind === 'family',
        kind,
        product: creationProduct,
      }).limit(1);

      if (actor.productAware === false) {
        const [incompatible] = await this.vaultWorkspaces(tx, actor.principal.id, {
          includeDeleting: true,
          kind,
          requiresUpdate: true,
        }).limit(1);

        if (incompatible) {
          requireProductAware(incompatible.product, false, actor.principal.method !== 'local-agent');
        }
      }

      if (enrolled && (!additional || kind === 'family')) {
        return null;
      }

      requireProductAware(product, actor.productAware, actor.principal.method !== 'local-agent');
      const { tenantId } = await this.insertTenant(tx, actor.principal.id, kind, product);
      const scopeId = randomUUID();

      await tx
        .insert(scopes)
        .values({ id: scopeId, tenantId, parentId: tenantId, kind: 'resource', objectBackup: true });

      return { tenantId, scopeId, product };
    });
  }

  async withAccount<T>(actor: SessionActor, work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.database.transaction(async (tx) => {
      await this.identity(tx, actor);

      return work(tx);
    });
  }

  async withScope<T>(
    actor: SessionActor,
    rawTarget: unknown,
    action: PersistenceAction,
    work: (access: ScopeAccess) => Promise<T>,
    deletingBackup = false,
  ) {
    const target = input(targetSchema, rawTarget);

    return this.withTenant(actor, target.tenantId, async (tx, tenant) => {
      const [membership] = await tx
        .select()
        .from(memberships)
        .where(
          and(
            eq(memberships.tenantId, target.tenantId),
            eq(memberships.userId, actor.principal.id),
            isNull(memberships.revokedAt),
          ),
        );

      if (!membership) {
        throw new HttpError(403, 'scope_access_denied');
      }

      const ancestry = await scopeAncestry(tx, target);
      const root = ancestry.at(-1);
      const scope = ancestry[0];
      const kinds = ancestry.map((entry) => entry.kind).join('/');

      if (
        !scope ||
        root?.id !== target.tenantId ||
        !['tenant', 'group/tenant', 'resource/tenant', 'resource/group/tenant'].includes(kinds)
      ) {
        throw new HttpError(403, 'scope_access_denied');
      }

      if (scope.deletingBackup && !deletingBackup) {
        throw new HttpError(409, 'vault_deletion_pending');
      }

      let allowedActions: readonly PersistenceAction[] = ['read', 'write', 'share', 'delete'];

      if (!membership.owner) {
        const assigned = await tx
          .select()
          .from(grants)
          .where(
            and(
              eq(grants.tenantId, target.tenantId),
              eq(grants.userId, actor.principal.id),
              inArray(
                grants.scopeId,
                ancestry.map((entry) => entry.id),
              ),
            ),
          );
        const grant = ancestry.map((entry) => assigned.find((row) => row.scopeId === entry.id)).find(Boolean);

        if (!grant || !actions[grant.role]?.includes(action)) {
          throw new HttpError(403, 'scope_access_denied');
        }

        allowedActions = actions[grant.role];
      }

      requireProductAware(tenant.product, actor.productAware, actor.principal.method !== 'local-agent');

      return work({ tx, actor, target, tenant, scope, ancestry, membership, actions: allowedActions });
    });
  }

  /** Serializes changes to an authenticated tenant. Callers must establish scope authority before granting access. */
  async withTenant<T>(
    actor: SessionActor,
    tenantId: string,
    work: (tx: Transaction, tenant: typeof tenants.$inferSelect) => Promise<T>,
  ): Promise<T> {
    return this.database.transaction(async (tx) => {
      await this.identity(tx, actor);

      const [tenant] = await tx.select().from(tenants).where(eq(tenants.id, tenantId)).for('update');

      const policy = this.policies.find(({ product }) => product === tenant?.product);

      if (!tenant || !policy) {
        throw new HttpError(403, 'scope_access_denied');
      }

      if (tenant.policyHash !== policy.hash) {
        throw new HttpError(409, 'policy_migration_required');
      }

      return work(tx, tenant);
    });
  }

  async createScope(actor: SessionActor, target: unknown, raw: unknown, objectBackup = false) {
    const value = input(scopeInputSchema, raw);

    return this.withScope(actor, target, 'share', async ({ tx, scope }) => {
      if (scope.kind === 'resource' || (value.kind === 'group' && scope.kind !== 'tenant')) {
        throw new HttpError(400, 'scope_parent_invalid');
      }

      const id = randomUUID();

      await tx
        .insert(scopes)
        .values({ id, tenantId: scope.tenantId, parentId: scope.id, kind: value.kind, objectBackup });

      return { tenantId: scope.tenantId, scopeId: id };
    });
  }

  async requireRecipient(context: ScopeAccess, userId: string) {
    const [member] = await context.tx
      .select()
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, context.target.tenantId),
          eq(memberships.userId, userId),
          isNull(memberships.revokedAt),
        ),
      );

    if (!member) {
      throw new HttpError(403, 'scope_access_denied');
    }

    if (member.owner) {
      return;
    }

    const assigned = await context.tx
      .select()
      .from(grants)
      .where(
        and(
          eq(grants.tenantId, context.target.tenantId),
          eq(grants.userId, userId),
          inArray(
            grants.scopeId,
            context.ancestry.map((entry) => entry.id),
          ),
        ),
      );
    const grant = context.ancestry.map((entry) => assigned.find((row) => row.scopeId === entry.id)).find(Boolean);

    if (!grant || !actions[grant.role]?.includes('read')) {
      throw new HttpError(403, 'scope_access_denied');
    }
  }

  async setMember(actor: SessionActor, target: unknown, raw: unknown) {
    const value = input(memberInputSchema, raw);

    return this.withScope(actor, target, 'share', async ({ tx, scope, membership }) => {
      if (scope.kind !== 'tenant' || !membership.owner) {
        throw new HttpError(403, 'scope_access_denied');
      }

      const [existing] = await tx
        .select()
        .from(memberships)
        .where(and(eq(memberships.tenantId, scope.tenantId), eq(memberships.userId, value.userId)));
      const [user] = await tx
        .select({ verified: authSchema.users.emailVerifiedAt })
        .from(authSchema.users)
        .where(eq(authSchema.users.id, value.userId));

      if (existing?.owner) {
        throw new HttpError(409, 'ownership_transfer_required');
      }

      if (!user?.verified) {
        throw new HttpError(400, 'member_unavailable');
      }

      const revokedAt = value.active ? null : new Date();

      await tx
        .insert(memberships)
        .values({ tenantId: scope.tenantId, userId: value.userId, revokedAt })
        .onConflictDoUpdate({ target: [memberships.tenantId, memberships.userId], set: { revokedAt } });

      // Rejoining does not resurrect grants from an earlier membership.
      await tx.delete(grants).where(and(eq(grants.tenantId, scope.tenantId), eq(grants.userId, value.userId)));

      await this.revokeKeyDevices(tx, scope.tenantId, value.userId);

      await tx
        .update(tenants)
        .set({ epoch: sql`${tenants.epoch} + 1` })
        .where(eq(tenants.id, scope.tenantId));

      return { changed: true };
    });
  }

  async setGrant(actor: SessionActor, target: unknown, raw: unknown) {
    const value = input(grantInputSchema, raw);

    return this.withScope(actor, target, 'share', async ({ tx, scope, actor: current }) => {
      const [member] = await tx
        .select()
        .from(memberships)
        .where(
          and(
            eq(memberships.tenantId, scope.tenantId),
            eq(memberships.userId, value.userId),
            isNull(memberships.revokedAt),
          ),
        );

      if (!member || member.owner || value.userId === current.principal.id) {
        throw new HttpError(403, 'scope_access_denied');
      }

      const [previous] = await tx
        .select({ role: grants.role })
        .from(grants)
        .where(and(eq(grants.tenantId, scope.tenantId), eq(grants.scopeId, scope.id), eq(grants.userId, value.userId)));

      if (previous?.role !== value.role) {
        await this.revokeKeyDevices(tx, scope.tenantId, value.userId);
      }

      await tx
        .insert(grants)
        .values({ tenantId: scope.tenantId, scopeId: scope.id, userId: value.userId, role: value.role })
        .onConflictDoUpdate({ target: [grants.tenantId, grants.scopeId, grants.userId], set: { role: value.role } });

      await tx
        .update(tenants)
        .set({ epoch: sql`${tenants.epoch} + 1` })
        .where(eq(tenants.id, scope.tenantId));

      return { changed: true };
    });
  }

  vaultWorkspaces(
    tx: Transaction,
    userId: string,
    options: {
      after?: string;
      includeDeleting?: boolean;
      kind?: VaultWorkspaceKind;
      lock?: boolean;
      requiresUpdate?: boolean;
      legacyOnly?: boolean;
      product?: VaultProduct;
    } = {},
  ) {
    const {
      after,
      includeDeleting = false,
      kind,
      lock = false,
      requiresUpdate = false,
      legacyOnly = false,
      product,
    } = options;
    const directGrant = alias(grants, 'workspace_grant');
    const rootGrant = alias(grants, 'workspace_root_grant');
    const objectId = sql<string | null>`(
      select ${opaqueUnits.id} from ${opaqueUnits}
      where ${opaqueUnits.tenantId} = ${scopes.tenantId}
        and ${opaqueUnits.scopeId} = ${scopes.id}
        and ${opaqueUnits.domain} = 'private-resources'
        and not ${opaqueUnits.tombstone}
      order by ${opaqueUnits.cursor} desc
      limit 1
    )`.as('object_id');
    const readable = Object.keys(actions).filter((role) => actions[role].includes('read'));

    // Vaults are direct resource children. The nearer grant has precedence.
    const query = tx
      .select({
        tenantId: sql<string>`${tenants.id}`.as('workspace_tenant_id'),
        scopeId: sql<string>`${scopes.id}`.as('workspace_scope_id'),
        createdAt: tenants.createdAt,
        owner: memberships.owner,
        kind: tenants.vaultKind,
        product: sql<VaultProduct>`${tenants.product}`.as('workspace_product'),
        objectId,
        ...(includeDeleting ? { deletingBackup: scopes.deletingBackup } : {}),
      })
      .from(memberships)
      .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
      .innerJoin(scopes, and(eq(scopes.tenantId, tenants.id), eq(scopes.parentId, tenants.id)))
      .leftJoin(
        directGrant,
        and(
          eq(directGrant.tenantId, tenants.id),
          eq(directGrant.scopeId, scopes.id),
          eq(directGrant.userId, memberships.userId),
        ),
      )
      .leftJoin(
        rootGrant,
        and(
          eq(rootGrant.tenantId, tenants.id),
          eq(rootGrant.scopeId, tenants.id),
          eq(rootGrant.userId, memberships.userId),
        ),
      )
      .where(
        and(
          eq(memberships.userId, userId),
          isNull(memberships.revokedAt),
          this.policyMatches(requiresUpdate),
          legacyOnly ? eq(tenants.product, legacyVaultProduct) : undefined,
          product ? eq(tenants.product, product) : undefined,
          eq(scopes.kind, 'resource'),
          eq(scopes.objectBackup, true),
          or(eq(memberships.owner, true), inArray(sql`coalesce(${directGrant.role}, ${rootGrant.role})`, readable)),
          kind ? eq(tenants.vaultKind, kind) : undefined,
          kind === 'family' ? eq(memberships.owner, true) : undefined,
          exists(vaultRegistry(tx, true)),
          includeDeleting ? undefined : eq(scopes.deletingBackup, false),
          after ? gt(scopes.id, after) : undefined,
        ),
      )
      .orderBy(...(lock ? [asc(tenants.id), asc(scopes.id)] : [asc(scopes.id)]));

    return lock ? query.for('update', { of: tenants }) : query;
  }

  pendingVault(tx: Transaction, userId: string, kind: VaultWorkspaceKind, product?: VaultProduct) {
    return tx
      .select({ tenantId: tenants.id, scopeId: scopes.id, product: sql<VaultProduct>`${tenants.product}` })
      .from(memberships)
      .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
      .innerJoin(scopes, and(eq(scopes.tenantId, tenants.id), eq(scopes.parentId, tenants.id)))
      .where(
        and(
          eq(memberships.userId, userId),
          eq(memberships.owner, true),
          isNull(memberships.revokedAt),
          this.policyMatches(),
          product ? eq(tenants.product, product) : undefined,
          eq(scopes.kind, 'resource'),
          eq(scopes.objectBackup, true),
          eq(scopes.deletingBackup, false),
          eq(tenants.vaultKind, kind),
          notExists(vaultRegistry(tx)),
        ),
      )
      .orderBy(desc(tenants.createdAt), asc(scopes.id))
      .limit(1);
  }

  private async insertTenant(
    tx: Transaction,
    userId: string,
    vaultKind: VaultWorkspaceKind = 'personal',
    product = this.manifest.product,
  ) {
    const id = randomUUID();
    const hash = this.policies.find((policy) => policy.product === product)?.hash;

    if (!hash) {
      throw new HttpError(403, 'scope_access_denied');
    }

    await tx.insert(tenants).values({ id, product, policyHash: hash, vaultKind });

    await tx.insert(scopes).values({ id, tenantId: id, kind: 'tenant' });

    await tx.insert(memberships).values({ tenantId: id, userId, owner: true, ...householdOwner(vaultKind) });

    return { tenantId: id, scopeId: id };
  }

  private policyMatches(requiresUpdate = false) {
    const policies = this.policies.filter(({ product }) => !requiresUpdate || product !== legacyVaultProduct);

    return policies.length
      ? or(...policies.map(({ product, hash }) => and(eq(tenants.product, product), eq(tenants.policyHash, hash))))
      : sql`false`;
  }

  private async identity(tx: Transaction, actor: SessionActor) {
    const principal = requireFull(actor.principal);
    const user = await lockIdentity(tx, actor.sessionId, principal);
    const [session] = await tx
      .select({ value: authSchema.sessions.sess })
      .from(authSchema.sessions)
      .where(eq(authSchema.sessions.sid, actor.sessionId));
    const stored = session?.value as { passport?: { user?: { id?: string; version?: number } } } | undefined;

    if (
      !user.emailVerifiedAt ||
      stored?.passport?.user?.id !== principal.id ||
      stored.passport.user.version !== principal.version
    ) {
      throw new HttpError(401, 'authentication_required');
    }
  }

  private async revokeKeyDevices(tx: Transaction, tenantId: string, userId: string) {
    // Cloud authority freezes writes. Only a signed membership transition removes key recipients.
    const { keyDevices, keyScopes: vaultKeyScopes } = vaultSchema;
    const revoked = await tx
      .update(keyDevices)
      .set({ removalRequested: true })
      .where(and(eq(keyDevices.tenantId, tenantId), eq(keyDevices.ownerId, userId), isNull(keyDevices.revokedAt)))
      .returning({ scopeId: keyDevices.scopeId, domain: keyDevices.domain });

    for (const key of revoked) {
      await tx
        .update(vaultKeyScopes)
        .set({ phase: 'rotating' })
        .where(
          and(
            eq(vaultKeyScopes.tenantId, tenantId),
            eq(vaultKeyScopes.scopeId, key.scopeId),
            eq(vaultKeyScopes.domain, key.domain),
          ),
        );
    }
  }
}
