import { dataAad, VaultError, type WrappingContext, type DataEnvelope } from '@visomi-stack/shared-db';

export function validateVaultEnvelope(binding: WrappingContext | undefined, envelope: DataEnvelope): void {
  if (envelope.context.schemaVersion !== 1 || !['record', 'tombstone'].includes(envelope.context.kind)) {
    throw new VaultError('unsupported-version');
  }

  if (
    !binding ||
    envelope.context.key.generation > binding.key.generation ||
    dataAad({
      ...envelope.context,
      key: { ...binding.key, generation: envelope.context.key.generation },
      target: binding.key.scope,
    }) !== dataAad(envelope.context)
  ) {
    throw new VaultError('corrupt');
  }
}
