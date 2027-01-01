import { persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import { vaultProductSchema, type DomainPolicy, type KeyDomain, type CryptoScope } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, exists, isNotNull, isNull, sql } from 'drizzle-orm';

import type { Access, ScopeAccess } from '../access/service';

export type PrivatePolicy = Extract<DomainPolicy, { readers: 'client-keys-only' }>;
type ScopeContext = Pick<ScopeAccess, 'target' | 'tenant' | 'scope' | 'ancestry'>;
const { keyDevices, keyMembership, keyScopes } = vaultSchema;
const { scopes } = persistenceSchema;

export const keyPredicate = (key: KeyDomain) =>
  and(
    eq(keyScopes.tenantId, key.scope.tenantId),
    eq(keyScopes.scopeId, scopeId(key.scope)),
    eq(keyScopes.domain, key.domain),
  );

export const keyDevicePredicate = (key: KeyDomain, deviceId: string) =>
  and(
    eq(keyDevices.tenantId, key.scope.tenantId),
    eq(keyDevices.scopeId, scopeId(key.scope)),
    eq(keyDevices.domain, key.domain),
    eq(keyDevices.id, deviceId),
  );

export function vaultRegistry(tx: ScopeAccess['tx'], signedOnly = false) {
  // Bootstrap commits the first device and its registry in one transaction.
  return tx
    .select({ scopeId: keyScopes.scopeId })
    .from(keyScopes)
    .where(
      and(
        eq(keyScopes.tenantId, scopes.tenantId),
        eq(keyScopes.scopeId, scopes.id),
        eq(keyScopes.domain, 'private-resources'),
        signedOnly ? and(isNotNull(keyScopes.membershipHead), vaultHasBootstrap(tx)) : undefined,
      ),
    );
}

export function vaultHasBootstrap(tx: ScopeAccess['tx']) {
  return exists(
    tx
      .select({ epoch: keyMembership.epoch })
      .from(keyMembership)
      .where(
        and(
          eq(keyMembership.tenantId, keyScopes.tenantId),
          eq(keyMembership.scopeId, keyScopes.scopeId),
          eq(keyMembership.domain, keyScopes.domain),
          eq(keyMembership.epoch, 1),
          sql`${keyMembership.record}->'payload'->'change'->>'kind' = 'bootstrap'`,
        ),
      ),
  );
}

export function scopeId(scope: CryptoScope) {
  switch (scope.kind) {
    case 'tenant':
      return scope.tenantId;
    case 'group':
      return scope.groupId;
    default:
      return scope.resourceId;
  }
}

export class VaultAccess {
  constructor(readonly access: Access) {}

  policy(domain: string): PrivatePolicy {
    const policy = this.access.policy.domains.find((entry) => entry.domain === domain);

    if (
      policy?.readers !== 'client-keys-only' ||
      policy.location !== 'synchronized' ||
      policy.authorization.recordRules !== 'inherit'
    ) {
      throw new HttpError(409, 'domain_adapter_incompatible');
    }

    return policy;
  }

  key(context: ScopeContext, policy: PrivatePolicy, generation: number, requireKeyScope = false): KeyDomain {
    if (context.ancestry.some((entry) => entry.kind === 'group') && !policy.visibleMetadata.includes('group-id')) {
      throw new HttpError(409, 'domain_metadata_incompatible');
    }

    const scope = context.ancestry.find((entry) => entry.kind === policy.keyScope);

    if (!scope || (requireKeyScope && scope.id !== context.scope.id)) {
      throw new HttpError(403, 'scope_access_denied');
    }

    return {
      product: vaultProductSchema.parse(context.tenant.product),
      domain: policy.domain,
      generation,
      scope: this.identity(context, scope.kind),
    };
  }

  identity(context: ScopeContext, kind = context.scope.kind): CryptoScope {
    const tenantId = context.target.tenantId;
    const groupId = context.ancestry.find((entry) => entry.kind === 'group')?.id;

    if (kind === 'tenant') {
      return { kind, tenantId };
    }

    if (kind === 'group' && groupId) {
      return { kind, tenantId, groupId };
    }

    const resourceId = context.ancestry.find((entry) => entry.kind === 'resource')?.id;

    if (kind === 'resource' && resourceId) {
      return { kind, tenantId, groupId: groupId ?? null, resourceId };
    }

    throw new HttpError(403, 'scope_access_denied');
  }

  async registry(context: ScopeContext & Pick<ScopeAccess, 'tx'>, policy: PrivatePolicy, requireKeyScope = false) {
    const key = this.key(context, policy, 1, requireKeyScope);
    const registry = await this.findRegistry(context, key);

    if (!registry) {
      throw new HttpError(409, 'key_scope_uninitialized');
    }

    return { registry, key: { ...key, generation: registry.generation } };
  }

  async findRegistry({ tx }: Pick<ScopeAccess, 'tx'>, key: KeyDomain) {
    const [entry] = await tx
      .select({ registry: keyScopes, hasBootstrap: vaultHasBootstrap(tx) })
      .from(keyScopes)
      .where(keyPredicate(key));

    if (entry && (entry.registry.membershipHead === null || !entry.hasBootstrap)) {
      throw new HttpError(409, 'device_state_conflict');
    }

    return entry?.registry;
  }

  async currentDevice({ tx, actor }: ScopeAccess, key: KeyDomain, deviceId: string) {
    const [device] = await tx
      .select({
        signing: keyDevices.signing,
        localAgent: keyDevices.localAgent,
        writeGeneration: keyDevices.writeGeneration,
        acceptedWrites: keyDevices.acceptedWrites,
        jobKeyReaderVersion: keyDevices.jobKeyReaderVersion,
      })
      .from(keyDevices)
      .where(
        and(
          keyDevicePredicate(key, deviceId),
          eq(keyDevices.ownerId, actor.principal.id),
          isNull(keyDevices.revokedAt),
          eq(keyDevices.removalRequested, false),
        ),
      );

    return device;
  }
}
