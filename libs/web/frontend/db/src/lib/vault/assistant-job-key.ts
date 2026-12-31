import {
  assistantJobKeyObjectId,
  decodeAssistantJobVaultRecord,
  type AssistantJobVaultCoordinates,
  type AssistantJobVaultRecord,
} from '@nive/assistant-job-format';
import { isAssistantJobKeyRecord, VaultError, type DataEnvelope, type WrappingContext } from '@visomi-stack/shared-db';

import { validateVaultEnvelope } from './validate-envelope';

/** The transport must authorize a fresh signed pull for this binding and return its committed unit, never an outbox. */
export type PullCommittedJobKey = (
  binding: WrappingContext,
  objectId: string,
  signal: AbortSignal,
) => Promise<{
  workspace: 'personal' | 'family';
  generation: number;
  revision: number;
  envelope?: DataEnvelope;
}>;

export async function readAssistantJobKey(
  expected: AssistantJobVaultCoordinates,
  {
    crypto,
    binding,
    pull,
    signal,
    current,
    decrypt,
  }: {
    crypto: Crypto;
    binding: WrappingContext;
    pull: PullCommittedJobKey;
    signal: AbortSignal;
    current: () => void;
    decrypt: (envelope: DataEnvelope) => Promise<Uint8Array<ArrayBuffer>>;
  },
): Promise<AssistantJobVaultRecord> {
  let clear: Uint8Array<ArrayBuffer> | undefined;

  try {
    const { scope } = binding.key;

    if (
      binding.ownerId !== expected.accountId ||
      binding.use === 'household' ||
      scope.kind !== 'resource' ||
      scope.tenantId !== expected.tenantId ||
      scope.resourceId !== expected.vaultId
    ) {
      throw new VaultError('corrupt');
    }

    signal.throwIfAborted();
    const objectId = await assistantJobKeyObjectId(crypto, expected);

    current();
    signal.throwIfAborted();
    const { workspace, generation, revision, envelope } = await pull(structuredClone(binding), objectId, signal);

    current();
    signal.throwIfAborted();

    if (
      workspace !== 'personal' ||
      generation !== binding.key.generation ||
      !envelope ||
      !isAssistantJobKeyRecord(envelope.context) ||
      envelope.context.objectId !== objectId ||
      envelope.context.revision !== revision
    ) {
      throw new VaultError('corrupt');
    }

    validateVaultEnvelope(binding, envelope, true);
    const plaintext = await decrypt(envelope);

    clear = plaintext;

    current();
    signal.throwIfAborted();

    return decodeAssistantJobVaultRecord(clear);
  } catch {
    throw new VaultError('unavailable');
  } finally {
    clear?.fill(0);
  }
}
