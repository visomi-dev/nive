import { vaultSchema } from '@visomi-stack/backend-db';
import {
  deviceDeliveryLabel,
  type MembershipMember,
  type MembershipRecord,
  type RecoveryCopy,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, desc, eq, exists, isNull, sql } from 'drizzle-orm';

import type { ScopeAccess } from '../access/service';

const { keyDevices, recoveryCopies } = vaultSchema;

export async function saveRecoveryCopy(
  context: ScopeAccess,
  record: MembershipRecord,
  signer: MembershipMember | undefined,
  { copy, origin }: { copy: RecoveryCopy; origin: string },
) {
  const { change, epoch } = record.payload;
  const ownerId = context.actor.principal.id;

  if (
    change.kind !== 'approve' ||
    change.memberKind !== 'recovery' ||
    change.proof.ownerId !== ownerId ||
    copy.origin !== origin ||
    copy.signer.deviceId !== record.payload.signer ||
    copy.signer.signing !== signer?.challenge.keys.signing ||
    copy.membership.epoch !== epoch ||
    copy.membership.checkpoint !== record.next ||
    deviceDeliveryLabel(copy.recipient) !== deviceDeliveryLabel(change.delivery.binding)
  ) {
    throw new HttpError(400, 'request_invalid');
  }

  await context.tx.insert(recoveryCopies).values({
    ...context.target,
    domain: record.payload.key.domain,
    deviceId: change.proof.deviceId,
    copy,
  });
}

function activeRecoveryCopy({ tx, target }: Pick<ScopeAccess, 'tx' | 'target'>, domain: string, ownerId: string) {
  const device = tx
    .select({ id: keyDevices.id })
    .from(keyDevices)
    .where(
      and(
        eq(keyDevices.tenantId, recoveryCopies.tenantId),
        eq(keyDevices.scopeId, recoveryCopies.scopeId),
        eq(keyDevices.domain, recoveryCopies.domain),
        eq(keyDevices.id, recoveryCopies.deviceId),
        eq(keyDevices.ownerId, ownerId),
        eq(keyDevices.removalRequested, false),
        isNull(keyDevices.revokedAt),
      ),
    );

  return and(
    eq(recoveryCopies.tenantId, target.tenantId),
    eq(recoveryCopies.scopeId, target.scopeId),
    eq(recoveryCopies.domain, domain),
    exists(device),
  );
}

export async function hasActiveRecoveryCopy(
  context: Pick<ScopeAccess, 'tx' | 'target'>,
  domain: string,
  ownerId: string,
): Promise<boolean> {
  const [row] = await context.tx
    .select({ id: recoveryCopies.deviceId })
    .from(recoveryCopies)
    .where(activeRecoveryCopy(context, domain, ownerId))
    .limit(1);

  return Boolean(row);
}

export async function recoveryCopyIds(context: ScopeAccess, domain: string, ownerId = context.actor.principal.id) {
  const rows = await context.tx
    .select({ id: recoveryCopies.deviceId })
    .from(recoveryCopies)
    .where(activeRecoveryCopy(context, domain, ownerId));

  return new Set(rows.map(({ id }) => id));
}

export async function readRecoveryCopies(context: ScopeAccess, domain: string) {
  const rows = await context.tx
    .select({ copy: recoveryCopies.copy })
    .from(recoveryCopies)
    .where(activeRecoveryCopy(context, domain, context.actor.principal.id))
    .orderBy(desc(sql`(${recoveryCopies.copy}->'membership'->>'epoch')::integer`))
    .limit(64);

  return { copies: rows.map(({ copy }) => copy) };
}
