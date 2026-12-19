import { argon2id } from 'hash-wasm';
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

import { decodeBytes, encodeBytes } from '../crypto/cipher';

import { effLargeWordlist } from './eff-large-wordlist';
import { vaultArgon2idParameters } from './pin';

const maxFileSize = 20_000;
const maxMaterialLength = 8192;
const recoveryTitle = '# Nive recovery key';
const recoveryHeading = '## Recovery data';

const legacyFormat = 'visomi.vault-recovery.v3';
const encryptedFormat = 'visomi.vault-recovery.v4';

type RecoveryFormat = typeof legacyFormat | typeof encryptedFormat;

export function generateRecoveryPassphrase(crypto: Crypto): string {
  const words: string[] = [];
  const sample = new Uint16Array(1);
  const limit = 65536 - (65536 % effLargeWordlist.length);

  while (words.length < 6) {
    const [value] = crypto.getRandomValues(sample);

    if (value < limit) {
      words.push(effLargeWordlist[value % effLargeWordlist.length]);
    }
  }

  return words.join(' ');
}

function normalizePassphrase(phrase: string): string {
  return phrase.trim().toLowerCase().replaceAll(/\s+/g, ' ');
}

async function recoveryKey(phrase: string, salt: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  const password = new TextEncoder().encode(normalizePassphrase(phrase));

  try {
    const derived = await argon2id({ ...vaultArgon2idParameters, password, salt });
    const raw = Uint8Array.from(derived);

    derived.fill(0);

    try {
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);

      return key;
    } finally {
      raw.fill(0);
    }
  } finally {
    password.fill(0);
  }
}

function recoveryAad(lines: string[]): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(lines.join('\n'));
}

const recoverySignerSchema = signingPinSchema.omit({ membership: true });

function vaultHeader(format: RecoveryFormat, origin: string, ownerId: string, key: KeyDomain): string[] {
  const [kind, tenant, group, resource] = scopeTuple(key.scope);

  return [
    `Format: ${format}`,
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

export async function writeRecoveryText(
  origin: string,
  recipient: DeliveryBinding,
  signer: Omit<SigningPin, 'membership'>,
  { material, length, pin }: { material: string; length: number; pin: MembershipPin },
): Promise<{ file: Blob; passphrase: string }> {
  deliveryBindingSchema.parse(recipient);
  recoverySignerSchema.parse(signer);
  membershipPinSchema.parse(pin);

  if (
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > maxMaterialLength ||
    !encodedBytes(length).safeParse(material).success
  ) {
    throw new VaultError('corrupt');
  }

  const metadata = [
    ...vaultHeader(encryptedFormat, origin, recipient.ownerId, recipient.key),
    `Checkpoint: ${pin.checkpoint}`,
    `Epoch: ${pin.epoch}`,
    `Recipient device: ${recipient.deviceId}`,
    `Request: ${recipient.requestId}`,
    `Challenge: ${recipient.challenge}`,
    `Fingerprint: ${recipient.fingerprint}`,
    `Encryption key: ${recipient.encryption}`,
    `Approving device: ${signer.deviceId}`,
    `Signing key: ${signer.signing}`,
    `Identity bytes: ${length}`,
  ];
  const passphrase = generateRecoveryPassphrase(crypto);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await recoveryKey(passphrase, salt, 'encrypt');
  const bytes = decodeBytes(material, length);
  let ciphertext: ArrayBuffer;

  try {
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: recoveryAad(metadata) },
      key,
      bytes,
    );

    ciphertext = encrypted;
  } finally {
    bytes.fill(0);
  }

  const lines = [
    recoveryTitle,
    '',
    'Keep this file outside this device. You’ll need the recovery passphrase to open it.',
    'Avoid saving it to a cloud drive linked to the email you use for Nive.',
    '',
    'Guarda este archivo fuera de este dispositivo. Necesitas la frase de recuperación para abrirlo.',
    'Evita guardarlo en una nube vinculada al correo que usas en Nive.',
    '',
    recoveryHeading,
    ...metadata,
    `Salt: ${encodeBytes(salt)}`,
    `Nonce: ${encodeBytes(nonce)}`,
    `Identity: ${encodeBytes(new Uint8Array(ciphertext))}`,
    '',
  ];
  const file = new Blob([lines.join('\n')], { type: 'text/plain' });

  if (file.size > maxFileSize) {
    throw new VaultError('corrupt');
  }

  return { file, passphrase };
}

export async function readRecoveryText(
  file: File,
  key: Omit<KeyDomain, 'generation'> & { generation?: number },
  ownerId: string,
  origin: string,
  passphrase = '',
) {
  const plainText =
    file.type === '' || file.type === 'application/octet-stream' || file.type.split(';')[0] === 'text/plain';

  if (file.size > maxFileSize || !file.name.toLowerCase().endsWith('.txt') || !plainText) {
    throw new VaultError('recovery-required');
  }

  try {
    const buffer = await file.arrayBuffer();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer).replaceAll('\r\n', '\n');
    const { lines, generation, format, header } = readRecoveryHeader(text, origin, ownerId, key);

    const metadata = [...header];
    const field = (label: string) => {
      const line = lines.shift();
      const start = `${label}: `;

      if (!line?.startsWith(start)) {
        throw new VaultError('recovery-required');
      }

      metadata.push(line);

      return line.slice(start.length);
    };

    const { length, ...binding } = readRecoveryFields(field, ownerId, { ...key, generation });
    const legacy = format === legacyFormat;
    let bytes: Uint8Array<ArrayBuffer>;

    if (legacy) {
      bytes = decodeBytes(field('Identity'), length);
    } else {
      if (passphrase.length > 256 || !normalizePassphrase(passphrase)) {
        throw new VaultError('recovery-required');
      }

      const aad = recoveryAad(metadata);
      const salt = decodeBytes(field('Salt'), 16);
      const nonce = decodeBytes(field('Nonce'), 12);
      const ciphertext = decodeBytes(field('Identity'), length + 16);
      const derived = await recoveryKey(passphrase, salt, 'decrypt');

      const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: aad },
        derived,
        ciphertext,
      );

      bytes = new Uint8Array(plaintext);
    }

    if (lines.some((line) => line !== '')) {
      bytes.fill(0);

      throw new VaultError('recovery-required');
    }

    return { ...binding, bytes, legacy };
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

  if (fileLines[0] !== recoveryTitle || heading === -1 || heading !== fileLines.lastIndexOf(recoveryHeading)) {
    throw new VaultError('recovery-required');
  }

  const lines = fileLines.slice(heading + 1);
  const format = lines[0]?.slice('Format: '.length);
  const generationLine = lines[9];
  const generation = Number(generationLine?.slice('Generation: '.length));

  const generationOutOfRange =
    !Number.isSafeInteger(generation) || generation < 1 || generation > (key.generation ?? 2_147_483_647);

  if (generationOutOfRange || (format !== legacyFormat && format !== encryptedFormat)) {
    throw new VaultError('recovery-required');
  }

  const header = vaultHeader(format, origin, ownerId, { ...key, generation });

  for (const expected of header) {
    if (lines.shift() !== expected) {
      throw new VaultError('recovery-required');
    }
  }

  return { lines, generation, format, header };
}

function readRecoveryFields(field: (label: string) => string, ownerId: string, key: DeliveryBinding['key']) {
  const checkpoint = field('Checkpoint');
  const epoch = field('Epoch');

  if (!/^[1-9][0-9]*$/.test(epoch)) {
    throw new VaultError('recovery-required');
  }

  const pin = membershipPinSchema.parse({ checkpoint, epoch: Number(epoch) });
  const recipient = deliveryBindingSchema.parse({
    key,
    ownerId,
    deviceId: field('Recipient device'),
    requestId: field('Request'),
    challenge: field('Challenge'),
    fingerprint: field('Fingerprint'),
    encryption: field('Encryption key'),
  });
  const signer = recoverySignerSchema.parse({ deviceId: field('Approving device'), signing: field('Signing key') });
  const size = field('Identity bytes');
  const length = Number(size);

  if (!/^[1-9][0-9]{0,3}$/.test(size) || length > maxMaterialLength) {
    throw new VaultError('recovery-required');
  }

  return { recipient, signer, pin, length };
}
