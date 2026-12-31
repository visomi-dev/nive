import {
  AssistantJobFormatError,
  base64url,
  canonicalBytes,
  clearOwnedBytes,
  formatOperation,
  requireFormat,
  version,
  type Bytes,
} from './encoding';

export const rootBytes = 32;
const saltBytes = 16;
const nonceBytes = 12;
const tagBytes = 16;
const nonceOffset = 1 + saltBytes;
const ciphertextOffset = nonceOffset + nonceBytes;

export const sealOverheadBytes = ciphertextOffset + tagBytes;

const jobRootKey = Symbol('jobRootKey');

export type JobRoot = Readonly<{ [jobRootKey]: CryptoKey }>;

type SealCoordinates = readonly [purpose: string, accountId: string, jobId: string, ...(string | number)[]];

export function generateJobRoot(crypto: Crypto): Bytes {
  try {
    return crypto.getRandomValues(new Uint8Array(rootBytes));
  } catch {
    throw new AssistantJobFormatError();
  }
}

/** Imports an HKDF handle. The caller retains ownership of the input bytes. */
export function importJobRoot(crypto: Crypto, raw: Uint8Array): Promise<JobRoot> {
  return formatOperation(async () => {
    requireFormat(raw instanceof Uint8Array && raw.byteLength === rootBytes);
    const copy = Uint8Array.from(raw);

    try {
      const key = await crypto.subtle.importKey('raw', copy, 'HKDF', false, ['deriveKey']);

      return Object.freeze({ [jobRootKey]: key });
    } finally {
      clearOwnedBytes(copy);
    }
  });
}

function deriveKey(crypto: Crypto, root: JobRoot, coordinates: SealCoordinates, salt: Bytes, usage: KeyUsage) {
  const key = root[jobRootKey];

  requireFormat(key?.type === 'secret' && !key.extractable && key.algorithm.name === 'HKDF');

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt,
      info: canonicalBytes(['visomi.assistant-job-kdf', version, ...coordinates]),
    },
    key,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

function parameters(coordinates: SealCoordinates, salt: Bytes, iv: Bytes): AesGcmParams {
  return {
    name: 'AES-GCM',
    iv,
    additionalData: canonicalBytes(['visomi.assistant-job-seal', version, ...coordinates, base64url(salt)]),
    tagLength: tagBytes * 8,
  };
}

export async function sealEnvelope(
  crypto: Crypto,
  root: JobRoot,
  coordinates: SealCoordinates,
  plaintext: Bytes,
): Promise<Bytes> {
  const salt = crypto.getRandomValues(new Uint8Array(saltBytes));
  const nonce = crypto.getRandomValues(new Uint8Array(nonceBytes));
  const key = await deriveKey(crypto, root, coordinates, salt, 'encrypt');
  const ciphertext = await crypto.subtle.encrypt(parameters(coordinates, salt, nonce), key, plaintext);
  const sealed = new Uint8Array(plaintext.byteLength + sealOverheadBytes);

  sealed[0] = version;
  sealed.set(salt, 1);
  sealed.set(nonce, nonceOffset);
  sealed.set(new Uint8Array(ciphertext), ciphertextOffset);

  return sealed;
}

export function copyEnvelope(value: Uint8Array, minPlaintext: number, maxPlaintext: number): Bytes {
  requireFormat(
    value instanceof Uint8Array &&
      value.byteLength >= minPlaintext + sealOverheadBytes &&
      value.byteLength <= maxPlaintext + sealOverheadBytes,
  );

  return Uint8Array.from(value);
}

export async function openEnvelope(
  crypto: Crypto,
  root: JobRoot,
  coordinates: SealCoordinates,
  sealed: Bytes,
): Promise<Bytes> {
  requireFormat(sealed[0] === version);
  const salt = sealed.subarray(1, nonceOffset);
  const nonce = sealed.subarray(nonceOffset, ciphertextOffset);
  const key = await deriveKey(crypto, root, coordinates, salt, 'decrypt');

  const plaintext = await crypto.subtle.decrypt(
    parameters(coordinates, salt, nonce),
    key,
    sealed.subarray(ciphertextOffset),
  );

  return new Uint8Array(plaintext);
}
