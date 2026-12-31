import {
  dataAad,
  dataContextSchema,
  isAssistantJobKeyRecord,
  VaultError,
  type WrappingContext,
  type DataEnvelope,
} from '@visomi-stack/shared-db';

export function validateVaultEnvelope(
  binding: WrappingContext | undefined,
  envelope: DataEnvelope,
  personal = false,
): void {
  const { context } = envelope;
  const jobKey = isAssistantJobKeyRecord(context);

  if (
    context.schemaVersion !== 1 ||
    (jobKey ? !personal || binding?.use === 'household' : !['record', 'tombstone'].includes(context.kind))
  ) {
    throw new VaultError('unsupported-version');
  }

  if (
    !binding ||
    (jobKey && !dataContextSchema.safeParse(context).success) ||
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
