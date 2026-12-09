import { persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import { deviceHistoryLimit, type DeviceDelivery, type KeyDomain } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import type { ScopeAccess } from '../access/service';

/** Require grants for every retained replay generation after verifying the signed approval. */
export async function requireHistory(context: ScopeAccess, key: KeyDomain, history: readonly DeviceDelivery[]) {
  const required = await requiredHistoryGenerations(context, key);

  if (required.some((generation) => history.every((item) => !(item.binding.key.generation === generation)))) {
    throw new HttpError(409, 'device_history_required');
  }
}

export async function requireHouseholdHistoryCapacity(context: Pick<ScopeAccess, 'tx' | 'target'>, key: KeyDomain) {
  const generations = await requiredHistoryGenerations(context, key);

  if (generations.length > deviceHistoryLimit) {
    throw new HttpError(409, 'household_history_limit');
  }
}

export async function requiredHistoryGenerations(
  context: Pick<ScopeAccess, 'tx' | 'target'>,
  key: KeyDomain,
): Promise<number[]> {
  const events = vaultSchema.opaqueEvents;
  const streams = vaultSchema.opaqueStreams;
  const scopes = persistenceSchema.scopes;
  const withinKey = (scope: AnyPgColumn) => {
    switch (key.scope.kind) {
      case 'tenant':
        return undefined;
      case 'group':
        return or(
          eq(scope, key.scope.groupId),
          inArray(
            scope,
            context.tx
              .select({ id: scopes.id })
              .from(scopes)
              .where(and(eq(scopes.tenantId, key.scope.tenantId), eq(scopes.parentId, key.scope.groupId))),
          ),
        );
      case 'resource':
        return eq(scope, key.scope.resourceId);
    }
  };
  const retained = await context.tx
    .selectDistinct({
      generation: sql<number>`coalesce(${events.envelope}->>'generation', ${events.envelope}->'context'->'key'->>'generation')::integer`,
    })
    .from(events)
    .where(and(eq(events.tenantId, context.target.tenantId), withinKey(events.scopeId), eq(events.domain, key.domain)))
    .limit(deviceHistoryLimit + 2);
  const snapshots = await context.tx
    .selectDistinct({ generation: sql<number>`(unit->>'generation')::integer` })
    .from(streams)
    .crossJoinLateral(sql`jsonb_array_elements(${streams.snapshotUnits}) AS unit`)
    .where(
      and(
        eq(streams.tenantId, context.target.tenantId),
        withinKey(streams.scopeId),
        eq(streams.domain, key.domain),
        sql`unit->'envelope' <> 'null'::jsonb`,
      ),
    )
    .limit(deviceHistoryLimit + 2);

  return [...new Set([...retained, ...snapshots].map(({ generation }) => generation))]
    .filter((generation) => generation !== key.generation)
    .sort((left, right) => left - right);
}
