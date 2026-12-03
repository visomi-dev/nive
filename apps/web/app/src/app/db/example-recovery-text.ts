import {
  deliveryBindingSchema,
  encodedBytes,
  membershipPinSchema,
  scopeTuple,
  signingPinSchema,
  VaultError,
  type DeliveryBinding,
  type KeyDomain,
  type MembershipPin,
  type SigningPin,
} from '@visomi-stack/shared-db';
import { decodeBytes } from '@visomi-stack/web-frontend-db';

const maxFileSize = 20_000;
const maxMaterialLength = 8192;
const recoveryHeading = '## Recovery data';

function vaultHeader(origin: string, ownerId: string, key: KeyDomain, version: 2 | 3): string[] {
  const [kind, tenant, group, resource] = scopeTuple(key.scope);

  return [
    `Format: visomi.vault-recovery.v${version}`,
    `Origin: ${origin}`,
    `Owner: ${ownerId}`,
    `Product: ${key.product}`,
    `Domain: ${key.domain}`,
    `Scope: ${kind}`,
    `Tenant: ${tenant}`,
    `Group: ${group ?? '-'}`,
    `Resource: ${resource ?? '-'}`,
    `Generation: ${key.generation}`,
  ];
}

export function writeRecoveryText(
  origin: string,
  recipient: DeliveryBinding,
  signer: SigningPin,
  { material, length, pin }: { material: string; length: number; pin?: MembershipPin },
): Blob {
  deliveryBindingSchema.parse(recipient);
  signingPinSchema.parse(signer);

  if (pin) {
    membershipPinSchema.parse(pin);
  }

  if (
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > maxMaterialLength ||
    !encodedBytes(length).safeParse(material).success
  ) {
    throw new VaultError('corrupt');
  }

  const lines = [
    '# Visomi Vault recovery key',
    '',
    'Keep this private file somewhere safe outside your device.',
    'To restore access, sign in, open this vault, then choose “Link a device” and “Recover with a saved key”.',
    '',
    'Guarda este archivo privado en un lugar seguro fuera de tu dispositivo.',
    'Para recuperar el acceso, inicia sesión, abre esta bóveda y elige «Vincular un dispositivo» y «Recuperar con una clave guardada».',
    '',
    recoveryHeading,
    ...vaultHeader(origin, recipient.ownerId, recipient.key, pin ? 3 : 2),
    ...(pin ? [`Checkpoint: ${pin.checkpoint}`, `Epoch: ${pin.epoch}`] : []),
    `Recipient device: ${recipient.deviceId}`,
    `Request: ${recipient.requestId}`,
    `Challenge: ${recipient.challenge}`,
    `Fingerprint: ${recipient.fingerprint}`,
    `Encryption key: ${recipient.encryption}`,
    `Approving device: ${signer.deviceId}`,
    `Signing key: ${signer.signing}`,
    `Identity bytes: ${length}`,
    `Identity: ${material}`,
    '',
  ];
  const file = new Blob([lines.join('\n')], { type: 'text/plain' });

  if (file.size > maxFileSize) {
    throw new VaultError('corrupt');
  }

  return file;
}

export async function readRecoveryText(
  file: File,
  key: Omit<KeyDomain, 'generation'> & { generation?: number },
  ownerId: string,
  origin: string,
) {
  const plainText =
    file.type === '' || file.type === 'application/octet-stream' || file.type.split(';')[0] === 'text/plain';

  if (file.size > maxFileSize || !file.name.toLowerCase().endsWith('.txt') || !plainText) {
    throw new VaultError('recovery-required');
  }

  try {
    const buffer = await file.arrayBuffer();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer).replaceAll('\r\n', '\n');
    const { lines, version, generation } = readRecoveryHeader(text, origin, ownerId, key);

    const field = (label: string) => {
      const line = lines.shift();
      const start = `${label}: `;

      if (!line?.startsWith(start)) {
        throw new VaultError('recovery-required');
      }

      return line.slice(start.length);
    };

    return readRecoveryFields(field, lines, version, ownerId, { ...key, generation });
  } catch {
    // Schema and decoder diagnostics can contain file contents.
    throw new VaultError('recovery-required');
  }
}

function readRecoveryHeader(
  text: string,
  origin: string,
  ownerId: string,
  key: Parameters<typeof readRecoveryText>[1],
) {
  const fileLines = text.split('\n');
  const heading = fileLines.indexOf(recoveryHeading);

  if (heading === -1 || heading !== fileLines.lastIndexOf(recoveryHeading)) {
    throw new VaultError('recovery-required');
  }

  const lines = fileLines.slice(heading + 1);
  const version: 2 | 3 = lines[0] === 'Format: visomi.vault-recovery.v3' ? 3 : 2;
  const generationLine = lines[9];
  const generation = Number(generationLine?.slice('Generation: '.length));

  const generationOutOfRange =
    !Number.isSafeInteger(generation) || generation < 1 || generation > (key.generation ?? 2_147_483_647);

  if (generationOutOfRange) {
    throw new VaultError('recovery-required');
  }

  if (version === 2) {
    const matchesFirstGeneration = generation === 1 && (key.generation ?? 1) === 1;

    if (!matchesFirstGeneration) {
      throw new VaultError('recovery-required');
    }
  }

  for (const expected of vaultHeader(origin, ownerId, { ...key, generation }, version)) {
    if (lines.shift() !== expected) {
      throw new VaultError('recovery-required');
    }
  }

  return { lines, version, generation };
}

function readRecoveryFields(
  field: (label: string) => string,
  lines: string[],
  version: 2 | 3,
  ownerId: string,
  key: DeliveryBinding['key'],
) {
  const checkpoint = version === 3 ? field('Checkpoint') : undefined;
  const epoch = version === 3 ? field('Epoch') : undefined;

  if (epoch && !/^[1-9][0-9]*$/.test(epoch)) {
    throw new VaultError('recovery-required');
  }

  const pin = version === 3 ? membershipPinSchema.parse({ checkpoint, epoch: Number(epoch) }) : undefined;
  const recipient = deliveryBindingSchema.parse({
    key,
    ownerId,
    deviceId: field('Recipient device'),
    requestId: field('Request'),
    challenge: field('Challenge'),
    fingerprint: field('Fingerprint'),
    encryption: field('Encryption key'),
  });
  const signer = signingPinSchema.parse({ deviceId: field('Approving device'), signing: field('Signing key') });
  const size = field('Identity bytes');
  const material = field('Identity');
  const length = Number(size);

  if (lines.some((line) => line !== '') || !/^[1-9][0-9]{0,3}$/.test(size) || length > maxMaterialLength) {
    throw new VaultError('recovery-required');
  }

  return { recipient, signer, pin, bytes: decodeBytes(material, length) };
}
