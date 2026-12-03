import { vaultSchema } from '@visomi-stack/backend-db';
import type { DeviceDelivery, KeyDomain } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, sql } from 'drizzle-orm';

import type { ScopeAccess } from '../access/service';

/** Require grants for every retained replay generation after verifying the signed approval. */
export async function requireHistory(context: ScopeAccess, key: KeyDomain, history: readonly DeviceDelivery[]) {
  const required = await requiredHistoryGenerations(context, key);

  if (required.some((generation) => history.every((item) => !(item.binding.key.generation === generation)))) {
    throw new HttpError(409, 'device_history_required');
  }
}

export async function requiredHistoryGenerations(context: ScopeAccess, key: KeyDomain): Promise<number[]> {
  const events = vaultSchema.opaqueEvents;
  const required = await context.tx
    .selectDistinct({
      generation: sql<number>`coalesce(${events.envelope}->>'generation', ${events.envelope}->'context'->'key'->>'generation')::integer`,
    })
    .from(events)
    .where(
      and(
        eq(events.tenantId, context.target.tenantId),
        eq(events.scopeId, context.scope.id),
        eq(events.domain, key.domain),
      ),
    )
    .limit(66);

  return required
    .map(({ generation }) => generation)
    .filter((generation) => generation !== key.generation)
    .sort((left, right) => left - right);
}
