import { HttpErrorResponse } from '@angular/common/http';
import type { Session } from '@nive/web-angular/auth/session/session';
import {
  assistantJobKeyReaderOffer,
  syncBatchPushTimeoutMs,
  syncProtocol,
  syncPushReceiptSchema,
  syncReadBody,
  syncStateBody,
  type SyncHead,
  VaultError,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { signSyncRequest, type DeviceCustody, type ReplicaTransport } from '@visomi-stack/web-frontend-db';

import type { DatabaseHttp } from '../shared/db/http';
import { retryVaultRequest } from '../shared/db/vault-retry';

import type { VaultRoster, VerifiedMembership } from './example-membership';
import { vaultPushRejection } from './vault-sync-conflict';

export type TransportOptions = {
  api: Pick<DatabaseHttp, 'vault'> & Partial<Pick<DatabaseHttp, 'waitForLimit'>>;
  session: Pick<Session, 'token'>;
  path: string;
  crypto: Crypto;
  custody: Pick<DeviceCustody, 'ready' | 'sign'> & Partial<Pick<DeviceCustody, 'withCurrentBinding'>>;
  binding: WrappingContext;
  registry: () => VaultRoster | undefined;
  membership?: () => VerifiedMembership | undefined;
  onPushFailure?: (error: unknown) => void;
  memoryCancellation?: () => AbortSignal | undefined;
};

export function vaultTransport(options: TransportOptions): ReplicaTransport {
  return {
    async pull(head, signal, capacity) {
      const registry = options.registry();

      if (!registry) {
        throw new VaultError('unavailable');
      }

      const body = {
        protocols: registry.household ? [syncProtocol] : [syncProtocol, assistantJobKeyReaderOffer],
        head,
        limit: registry.objectBackup ? 100 : 25,
        writerState: true as const,
        ...(capacity && { capacity }),
        ...(options.membership && { signedState: true as const }),
      };
      const authorization = await signedSyncAction(options, registry, (csrf) => syncReadBody(body, csrf), signal);
      const request = { ...body, authorization };

      // Stay inside the pull so verified pages remain available for the replica's atomic commit.
      const pull = () => sendSyncRequest(options, 'pull', request, signal);
      const response = await retryVaultRequest(pull, signal, options.api.waitForLimit);

      if (
        !response ||
        typeof response !== 'object' ||
        !('protocol' in response) ||
        response.protocol !== syncProtocol
      ) {
        throw new VaultError('unsupported-version');
      }

      return response;
    },
    async push(value, operation) {
      if (value.authorization.deviceId !== options.binding.deviceId) {
        throw new VaultError('revision-conflict');
      }

      const lifetime = options.memoryCancellation?.();
      const signal = lifetime ? AbortSignal.any([operation, lifetime]) : operation;
      const request = { ...value, protocols: [syncProtocol] };
      const push = () =>
        sendSyncRequest(options, 'push', request, signal, syncBatchPushTimeoutMs).catch((error: unknown) => {
          if (!signal.aborted) {
            options.onPushFailure?.(error);
          }

          throw error;
        });
      const response = await retryVaultRequest(push, signal, options.api.waitForLimit).catch((error: unknown) => {
        throw vaultPushRejection(error, options.binding.key.product);
      });

      const receipt = syncPushReceiptSchema.safeParse(response);

      if (!receipt.success) {
        throw new VaultError('unavailable');
      }

      return receipt.data;
    },
  };
}

export function sendSyncRequest(
  { api, path, custody }: TransportOptions,
  action: 'pull' | 'push' | 'checkpoint' | 'activity',
  request: unknown,
  signal: AbortSignal,
  timeoutMs?: number,
) {
  const endpoint = `${path}/sync/${action}`;
  // Each activity page is signed with current custody. Its read-only fetch does not need to hold the storage lock.
  const fence = action === 'activity' ? undefined : custody.withCurrentBinding?.bind(custody);

  if (fence) {
    return api.vault(endpoint, request, signal, 'POST', { timeoutMs, fence });
  }

  return timeoutMs ? api.vault(endpoint, request, signal, 'POST', timeoutMs) : api.vault(endpoint, request, signal);
}

export async function publishCheckpoint(
  options: TransportOptions,
  head: SyncHead,
  stateDigest: string,
  signal: AbortSignal,
) {
  const { binding, crypto, custody } = options;
  const membership = options.membership?.();
  const registry = options.registry();

  if (
    !membership ||
    registry?.phase !== 'ready' ||
    registry.key.generation !== binding.key.generation ||
    registry.epoch !== membership.head.pin.epoch
  ) {
    return;
  }

  const proof = { head, stateDigest, membershipCheckpoint: membership.head.pin.checkpoint };
  const authorization = await signSyncRequest({ crypto, binding, custody }, registry.epoch, syncStateBody(proof), () =>
    signal.throwIfAborted(),
  );

  await sendSyncRequest(options, 'checkpoint', { ...proof, authorization }, signal).catch((error: unknown) => {
    if (
      signal.aborted ||
      !(error instanceof HttpErrorResponse) ||
      (error.status !== 0 && error.status !== 409 && error.status !== 429 && error.status < 500)
    ) {
      throw error;
    }
  });
}

export type SyncSigner = Pick<TransportOptions, 'session' | 'crypto' | 'custody' | 'binding'>;

export async function signedSyncAction(
  { session, crypto, custody, binding }: SyncSigner,
  registry: { key: WrappingContext['key']; epoch: number },
  body: (csrf: string) => unknown,
  signal: AbortSignal,
) {
  if (!custody.ready) {
    throw new VaultError('device-approval-required');
  }

  if (registry.key.generation !== binding.key.generation) {
    throw new VaultError('recovery-required');
  }

  const csrf = await session.token();

  return signSyncRequest({ crypto, binding, custody }, registry.epoch, body(csrf), () => signal.throwIfAborted());
}
