import { vaultSchema } from '@visomi-stack/backend-db';
import { deviceHistoryLimit, type DeviceDelivery, type KeyDomain } from '@visomi-stack/shared-db';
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
  const required = await context.tx
    .selectDistinct({
      generation: sql<number>`coalesce(${events.envelope}->>'generation', ${events.envelope}->'context'->'key'->>'generation')::integer`,
    })
    .from(events)
    .where(
      and(
        eq(events.tenantId, context.target.tenantId),
        eq(events.scopeId, context.target.scopeId),
        eq(events.domain, key.domain),
      ),
    )
    .limit(deviceHistoryLimit + 2);

  return required
    .map(({ generation }) => generation)
    .filter((generation) => generation !== key.generation)
    .sort((left, right) => left - right);
}
