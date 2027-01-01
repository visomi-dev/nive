import { vaultSchema } from '@visomi-stack/backend-db';
import { deviceActionMessage, operationIdSchema, type DeviceAction, type KeyDomain } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq } from 'drizzle-orm';

import { input, type ScopeAccess } from '../access/service';

import { verifyDeviceAction } from './device-proof';
import { requireCurrentOperation } from './operation-time';
import { keyDevicePredicate, type PrivatePolicy, type VaultAccess } from './vault-access';
import { refuseProductMismatch } from './vault-product';

export async function authorizeSyncDevice(
  vault: VaultAccess,
  context: ScopeAccess,
  policy: PrivatePolicy,
  { authorization, operationId, body }: { authorization?: DeviceAction; operationId?: string; body: unknown },
) {
  if (context.scope.kind !== policy.authorization.scope) {
    throw new HttpError(403, 'scope_access_denied');
  }

  if (!authorization) {
    throw new HttpError(403, 'device_approval_required');
  }

  if (authorization.key.product !== context.tenant.product) {
    refuseProductMismatch(context.actor.principal.method !== 'local-agent');
  }

  const { key, registry } = await vault.registry(context, policy);
  const target = vault.identity(context);
  const id = input(operationIdSchema, operationId ?? authorization.operationId);
  const expected = { ...authorization, key, target, operationId: id, epoch: registry.epoch };

  if (deviceActionMessage(expected) !== deviceActionMessage(authorization)) {
    throw new HttpError(409, 'device_state_conflict');
  }

  const device = await vault.currentDevice(context, key, authorization.deviceId);

  if (!device) {
    throw new HttpError(403, 'device_approval_required');
  }

  verifyDeviceAction(device.signing, authorization, body);
  requireCurrentOperation(id, policy);

  return {
    key,
    registry,
    target,
    authorization,
    localAgent: device.localAgent,
    jobKeyReaderVersion: device.jobKeyReaderVersion,
    writer: {
      id: authorization.deviceId,
      accepted: device.writeGeneration === key.generation ? device.acceptedWrites : 0,
    },
  };
}

// A signed pull ties the local-agent session to a registered member, including older enrollments.
export async function recognizeRuntimeDevice(context: ScopeAccess, key: KeyDomain, deviceId: string) {
  const { keyDevices } = vaultSchema;
  const [recognized] = await context.tx
    .update(keyDevices)
    .set({ localAgent: true })
    .where(and(keyDevicePredicate(key, deviceId), eq(keyDevices.localAgent, false)))
    .returning({ id: keyDevices.id });

  return Boolean(recognized);
}
