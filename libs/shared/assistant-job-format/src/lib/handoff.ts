import {
  AssistantJobFormatError,
  boundedInt,
  canonicalBytes,
  clearOwnedBytes,
  digestText,
  formatOperation,
  jobCoordinates,
  protocolId,
  requireFormat,
  sha256,
  version,
  type Bytes,
  type JobContext,
} from './encoding';
import { rootBytes } from './envelope';

const modulusLength = 3072;
const ciphertextBytes = modulusLength / 8;
const hash = 'SHA-256';
const algorithm = { name: 'RSA-OAEP', hash };

export type HandoffContext = JobContext &
  Readonly<{
    environment: string;
    release: string;
    round: number;
    runId: string;
    offerId: string;
    expiresAt: number;
    phoneChallenge: string;
    keyFingerprint: string;
    manifestDigest: string;
  }>;

function handoffLabel(context: HandoffContext, keyFingerprint: string): Bytes {
  const { environment, release } = context;

  requireFormat(typeof environment === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(environment));
  requireFormat(typeof release === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(release));

  return canonicalBytes([
    'visomi.assistant-job-handoff',
    version,
    environment,
    release,
    ...jobCoordinates(context),
    boundedInt(context.round, 1, 6),
    protocolId(context.runId),
    protocolId(context.offerId),
    boundedInt(context.expiresAt, 1, Number.MAX_SAFE_INTEGER),
    digestText(context.phoneChallenge),
    keyFingerprint,
    digestText(context.manifestDigest),
  ]);
}

function requireRsaKey(key: CryptoKey, type: 'public' | 'private', usage: 'encrypt' | 'decrypt') {
  const params = key.algorithm as Partial<RsaHashedKeyAlgorithm>;
  const exponent = params.publicExponent;

  requireFormat(
    key.type === type &&
      (type === 'public' || !key.extractable) &&
      key.usages.includes(usage) &&
      params.name === algorithm.name &&
      params.modulusLength === modulusLength &&
      params.hash?.name === hash &&
      exponent?.length === 3 &&
      exponent[0] === 1 &&
      exponent[1] === 0 &&
      exponent[2] === 1,
  );
}

export function createHandoffReceiver(
  crypto: Crypto,
): Promise<{ privateKey: CryptoKey; spki: Bytes; keyFingerprint: string }> {
  return formatOperation(async () => {
    const { publicKey, privateKey } = await crypto.subtle.generateKey(
      { ...algorithm, modulusLength, publicExponent: new Uint8Array([1, 0, 1]) },
      false,
      ['encrypt', 'decrypt'],
    );
    const encoded = await crypto.subtle.exportKey('spki', publicKey);
    const spki = new Uint8Array(encoded);
    const keyFingerprint = await sha256(crypto, spki);

    return { privateKey, spki, keyFingerprint };
  });
}

export function wrapJobRoot(
  crypto: Crypto,
  raw: Uint8Array,
  expected: HandoffContext,
  receiverSpki: Uint8Array,
): Promise<Bytes> {
  return formatOperation(async () => {
    const fingerprint = digestText(expected.keyFingerprint);
    const label = handoffLabel(expected, fingerprint);

    requireFormat(raw instanceof Uint8Array && raw.byteLength === rootBytes);
    requireFormat(receiverSpki instanceof Uint8Array && receiverSpki.byteLength === 422);
    const spki = Uint8Array.from(receiverSpki);
    const copy = Uint8Array.from(raw);

    try {
      const actualFingerprint = await sha256(crypto, spki);

      requireFormat(actualFingerprint === fingerprint);
      const key = await crypto.subtle.importKey('spki', spki, algorithm, false, ['encrypt']);

      requireRsaKey(key, 'public', 'encrypt');
      const ciphertext = await crypto.subtle.encrypt({ name: algorithm.name, label }, key, copy);

      return new Uint8Array(ciphertext);
    } finally {
      clearOwnedBytes(copy);
    }
  });
}

/** The caller obtains the expected fingerprint from the live receiver. The caller owns the returned root bytes. */
export function unwrapJobRoot(
  crypto: Crypto,
  privateKey: CryptoKey,
  expected: HandoffContext,
  ciphertext: Uint8Array,
): Promise<Bytes> {
  return formatOperation(async () => {
    const label = handoffLabel(expected, digestText(expected.keyFingerprint));

    requireRsaKey(privateKey, 'private', 'decrypt');
    requireFormat(ciphertext instanceof Uint8Array && ciphertext.byteLength === ciphertextBytes);
    const decrypted = await crypto.subtle.decrypt(
      { name: algorithm.name, label },
      privateKey,
      Uint8Array.from(ciphertext),
    );
    const plaintext = new Uint8Array(decrypted);

    if (plaintext.byteLength !== rootBytes) {
      clearOwnedBytes(plaintext);

      throw new AssistantJobFormatError();
    }

    return plaintext;
  });
}
