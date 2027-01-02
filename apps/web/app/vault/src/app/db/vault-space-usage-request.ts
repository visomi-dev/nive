import type { Session } from '@nive/web-angular/auth/session/session';
import {
  vaultProductHeader,
  vaultProductProtocol,
  vaultSpaceUsageBody,
  vaultSpaceUsageResponseSchema,
  vaultSpaceUsageVersion,
} from '@visomi-stack/shared-db';

import { signedSyncAction, type SyncSigner } from './vault-sync-requests';

export async function readVaultSpaceUsage(
  access: Pick<SyncSigner, 'binding' | 'custody'> & { view: Pick<Window, 'crypto' | 'fetch'>; signal: AbortSignal },
  session: Pick<Session, 'token' | 'cancellation'>,
  registry: Parameters<typeof signedSyncAction>[1],
  path: string,
  unlocked: AbortSignal,
) {
  const { binding, custody, view } = access;
  const signal = AbortSignal.any([access.signal, unlocked, session.cancellation(), AbortSignal.timeout(3000)]);
  const csrf = await session.token();
  const version = vaultSpaceUsageVersion;
  const authorization = await signedSyncAction(
    { binding, custody, crypto: view.crypto, session: { token: async () => csrf } },
    registry,
    (token) => vaultSpaceUsageBody(version, token),
    signal,
  );

  // This optional read has no effect on the sync queue or its rate-limit state.
  const response = await view.fetch(`/api/vault${path}/space-usage`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrf,
      [vaultProductHeader]: vaultProductProtocol,
    },
    body: JSON.stringify({ version, authorization }),
    signal,
  });

  if (response.ok) {
    const payload: unknown = await response.json();

    return vaultSpaceUsageResponseSchema.parse(payload);
  }

  return undefined;
}
