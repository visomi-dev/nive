import { vaultSchema } from '@visomi-stack/backend-db';
import { deviceActionMessage, operationIdSchema, type DeviceAction, type KeyDomain } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull } from 'drizzle-orm';

import { input, type ScopeAccess } from '../access/service';

import { verifyDeviceAction } from './device-proof';
import { scopeId } from './vault-access';

const { keyDevices } = vaultSchema;

export async function requireSyncDevice(
  context: ScopeAccess,
  key: KeyDomain,
  epoch: number,
  { authorization, operationId, body }: { authorization: DeviceAction; operationId: string; body: unknown },
) {
  if (
    authorization.epoch !== epoch ||
    authorization.operationId !== operationId ||
    deviceActionMessage({ ...authorization, key }) !== deviceActionMessage(authorization)
  ) {
    throw new HttpError(409, 'device_state_conflict');
  }

  input(operationIdSchema, operationId);
  const [device] = await context.tx
    .select({ signing: keyDevices.signing, localAgent: keyDevices.localAgent })
    .from(keyDevices)
    .where(
      and(
        eq(keyDevices.tenantId, key.scope.tenantId),
        eq(keyDevices.scopeId, scopeId(key.scope)),
        eq(keyDevices.domain, key.domain),
        eq(keyDevices.id, authorization.deviceId),
        eq(keyDevices.ownerId, context.actor.principal.id),
        isNull(keyDevices.revokedAt),
        eq(keyDevices.removalRequested, false),
      ),
    );

  if (!device) {
    throw new HttpError(403, 'device_approval_required');
  }

  verifyDeviceAction(device.signing, authorization, body);

  return device;
}

// A signed pull ties the local-agent session to a registered member, including older enrollments.
export async function recognizeRuntimeDevice(context: ScopeAccess, key: KeyDomain, deviceId: string) {
  const [recognized] = await context.tx
    .update(keyDevices)
    .set({ localAgent: true })
    .where(
      and(
        eq(keyDevices.tenantId, key.scope.tenantId),
        eq(keyDevices.scopeId, scopeId(key.scope)),
        eq(keyDevices.domain, key.domain),
        eq(keyDevices.id, deviceId),
        eq(keyDevices.localAgent, false),
      ),
    )
    .returning({ id: keyDevices.id });

  return Boolean(recognized);
}
