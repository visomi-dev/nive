import {
  assistantJobKeyReaderOffer,
  syncPageSchema,
  syncProtocol,
  syncReadBody,
  syncStateBody,
  type MembershipHead,
  type SyncHead,
  type SyncStateMembership,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  membershipCrypto,
  signSyncRequest,
  SyncReplica,
  validateVaultEnvelope,
  webCryptoDigest,
  type ReplicaTransport,
} from '@visomi-stack/web-frontend-db';

import type { RuntimeCustody } from './vault-custody';
import { readHouseholdObject } from './vault-ledger-objects';
import type { FileVaultStorage } from './vault-storage';
import { pushRuntimeWrite, vaultPath, VaultHttpError, type VaultHttp } from './vault-http';

export function runtimeVaultReplica({
  id,
  storage,
  custody,
  binding,
  membership,
  api,
  signal,
}: {
  id: string;
  storage: FileVaultStorage;
  custody: RuntimeCustody;
  binding: WrappingContext;
  membership: SyncStateMembership;
  api: VaultHttp;
  signal: AbortSignal;
}): SyncReplica {
  const { head } = membership;
  const { key } = head;
  const connection = { api, binding, device: custody.device, head, household: storage.household, signal };
  const current = () => signal.throwIfAborted();

  return new SyncReplica(id, key, key.scope, {
    store: storage,
    digest: webCryptoDigest(crypto),
    minimumEpoch: head.pin.epoch,
    verifyState: storage.household
      ? async (unit) => {
          await readHouseholdObject(custody, binding, signal, unit);
        }
      : undefined,
    reconcileWriter: (accepted) => custody.vault.writer.reconcile(accepted, current),
    checkpoints: {
      crypto: membershipCrypto(crypto),
      membership: () => membership,
      deviceId: binding.deviceId,
      publish: (position, stateDigest, lifetime) =>
        publishRuntimeCheckpoint(connection, position, stateDigest, lifetime),
    },
    authenticate: async (envelope) => {
      current();
      validateVaultEnvelope(binding, envelope, !storage.household);

      await custody.vault.authenticateEnvelope(envelope);

      current();
    },
    transport: runtimeReplicaTransport(connection),
  });
}

type ReplicaConnection = {
  api: VaultHttp;
  binding: WrappingContext;
  device: RuntimeCustody['device'];
  head: MembershipHead;
  household: boolean;
  signal: AbortSignal;
};

async function publishRuntimeCheckpoint(
  { api, binding, device, head, signal }: ReplicaConnection,
  position: SyncHead,
  stateDigest: string,
  lifetime: AbortSignal,
): Promise<void> {
  const path = vaultPath(binding.key);
  const requestSignal = AbortSignal.any([signal, lifetime]);
  const proof = { head: position, stateDigest, membershipCheckpoint: head.pin.checkpoint };
  const authorization = await signSyncRequest(
    { crypto, binding, custody: device },
    head.pin.epoch,
    syncStateBody(proof),
    () => requestSignal.throwIfAborted(),
  );

  await api.request(`${path}/sync/checkpoint`, requestSignal, { ...proof, authorization }).catch((error: unknown) => {
    if (
      requestSignal.aborted ||
      !(error instanceof VaultHttpError) ||
      (error.status !== 409 && error.status !== 429 && error.status < 500)
    ) {
      throw error;
    }
  });
}

function runtimeReplicaTransport({
  api,
  binding,
  device,
  head,
  household,
  signal,
}: ReplicaConnection): ReplicaTransport {
  const path = vaultPath(binding.key);
  const current = () => signal.throwIfAborted();

  return {
    pull: async (position, lifetime, capacity) => {
      const body = {
        protocols: household ? [syncProtocol] : [syncProtocol, assistantJobKeyReaderOffer],
        head: position,
        limit: 100,
        writerState: true as const,
        ...(capacity && { capacity }),
        signedState: true as const,
      };
      const authorization = await signSyncRequest(
        { crypto, binding, custody: device },
        head.pin.epoch,
        syncReadBody(body, api.csrf),
        current,
      );

      const response = await api.request(`${path}/sync/pull`, AbortSignal.any([signal, lifetime]), {
        ...body,
        authorization,
      });

      if (household && !(response && typeof response === 'object' && 'floor' in response)) {
        const page = syncPageSchema.parse(response);

        if (page.phase !== 'ready') {
          throw new Error('rotation_pending');
        }
      }

      return response;
    },
    push: (value, lifetime) =>
      pushRuntimeWrite(api, path, AbortSignal.any([signal, lifetime]), value, binding.key.product),
  };
}
