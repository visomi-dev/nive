import type { Database } from '@visomi-stack/backend-db';
import type { VaultWatchTarget } from '@visomi-stack/backend-shared';
import { deviceActionSchema, syncWatchBody, vaultProductProtocol, type ProductPolicy } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';

import { Access, input } from '../access/service';
import { readPrincipal, requireFull } from '../auth/shared/identity';

import { authorizeSyncDevice } from './sync-device';
import { scopeId, VaultAccess } from './vault-access';

export type VaultWatchSession = { id: string; user: unknown; csrf?: string };

export function createVaultWatch(database: Database, policy?: ProductPolicy) {
  const access = policy ? new Access(database, policy) : Access.vault(database);
  const vault = new VaultAccess(access);

  return async (session: VaultWatchSession, proof: unknown, protocol?: unknown): Promise<VaultWatchTarget> => {
    const current = await readPrincipal(database, session.user);
    const principal = requireFull(current || undefined);

    if (proof === undefined || !session.csrf) {
      throw new HttpError(403, 'device_approval_required');
    }

    const authorization = input(deviceActionSchema, proof);
    const target = { tenantId: authorization.target.tenantId, scopeId: scopeId(authorization.target) };
    const domain = vault.policy(authorization.key.domain);
    const body = syncWatchBody(session.csrf);

    return access.withScope(
      { sessionId: session.id, principal, productAware: protocol === vaultProductProtocol },
      target,
      'read',
      async (context) => {
        const { key, registry } = await authorizeSyncDevice(vault, context, domain, { authorization, body });

        if (registry.phase !== 'ready') {
          throw new HttpError(409, 'rotation_required');
        }

        return { scopeId: context.scope.id, keyScopeId: scopeId(key.scope), domain: domain.domain };
      },
    );
  };
}
