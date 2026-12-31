import { assistantJobKeyObjectId } from '@nive/assistant-job-format';
import {
  assistantJobKeyKind,
  dataAad,
  type DataContext,
  type DataEnvelope,
  type WrappingContext,
} from '@visomi-stack/shared-db';

async function jobKeyEnvelope(
  binding: WrappingContext,
  dek: Uint8Array<ArrayBuffer>,
  root: Uint8Array<ArrayBuffer>,
  previousCheckpoint: string | null,
): Promise<DataEnvelope> {
  const { key, ownerId } = binding;
  const { scope } = key;

  if (scope.kind !== 'resource') {
    throw new Error('expected-resource');
  }

  const objectId = await assistantJobKeyObjectId(crypto, {
    accountId: ownerId,
    tenantId: scope.tenantId,
    vaultId: scope.resourceId,
    jobId: crypto.randomUUID(),
  });
  const context: DataContext = {
    key,
    target: scope,
    objectId,
    kind: assistantJobKeyKind,
    schemaVersion: 1,
    revision: 1,
    previousCheckpoint,
  };
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const bytes = Buffer.alloc(4096);
  const metadata = Buffer.from('[null,[]]');

  bytes.writeUInt32BE(root.length + metadata.length);
  bytes.set(root, 4);
  bytes.set(metadata, 4 + root.length);

  try {
    const aes = await crypto.subtle.importKey('raw', dek, 'AES-GCM', false, ['encrypt']);
    const payload = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(dataAad(context)) },
      aes,
      bytes,
    );

    return {
      format: 'visomi.data',
      version: 2,
      algorithm: 'A256GCM',
      context,
      nonce: Buffer.from(nonce).toString('base64url'),
      ciphertext: Buffer.from(payload).toString('base64url'),
    };
  } finally {
    bytes.fill(0);
  }
}

export async function installJobKeyFixture(
  vault: { install: (binding: WrappingContext, key: Uint8Array) => Promise<void> },
  binding: WrappingContext,
  root: Uint8Array<ArrayBuffer>,
  checkpoint: string | null,
) {
  const dek = crypto.getRandomValues(new Uint8Array(32));

  try {
    await vault.install(binding, dek);

    const envelope = await jobKeyEnvelope(binding, dek, root, checkpoint);

    return envelope;
  } finally {
    dek.fill(0);
  }
}

export function excludesJobRoot(bytes: Buffer, root: Uint8Array): boolean {
  const copy = Buffer.from(root);

  try {
    return (
      !bytes.includes(copy) &&
      (['hex', 'base64', 'base64url'] as const).every((format) => !bytes.includes(copy.toString(format)))
    );
  } finally {
    copy.fill(0);
  }
}
