import {
  CryptoContractError,
  VaultError,
  dataAad,
  dataContextSchema,
  encodedBytes,
  maxVaultPlaintextBytes,
  parseDataEnvelope,
  wrappedKeySchema,
  wrappingAad,
  type VaultUnlock,
  wrappingContextSchema,
  type DataContext,
  type DataEnvelope,
  type VaultCrypto,
  type WrappedKey,
  type WrappingContext,
} from '@visomi-stack/shared-db';

export type VaultWrappingSecret = Uint8Array | CryptoKey;
export type BrowserVaultUnlock = VaultUnlock<CryptoKey>;

export function encodeBytes(data: Uint8Array): string {
  let binary = '';

  for (const byte of data) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function decodeBytes(encoded: string, length: number): Uint8Array<ArrayBuffer> {
  if (!encodedBytes(length).safeParse(encoded).success) {
    throw new CryptoContractError('malformed');
  }

  return Uint8Array.from(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')), (character) =>
    character.charCodeAt(0),
  );
}

function bytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(value);
}

const lengthPrefixBytes = 4;

function paddedLength(length: number): number {
  return Math.max(4096, 2 ** Math.ceil(Math.log2(length + lengthPrefixBytes)));
}

export type PreparedKeyWrap = {
  matches: (context: WrappingContext) => boolean;
  wrap: (raw: Uint8Array, context: WrappingContext) => Promise<WrappedKey>;
  expireAt: (deadline: number) => void;
  discard: () => void;
};

/** Reference WebCrypto adapter. Native clients implement the same wire/AAD separately. */
export class WebCryptoCipher implements VaultCrypto<CryptoKey> {
  private readonly encoder = new TextEncoder();

  constructor(private readonly crypto: Crypto) {
    if (!crypto?.subtle || typeof crypto.getRandomValues !== 'function') {
      throw new CryptoContractError('crypto-unavailable');
    }
  }

  randomBytes(length: number): Uint8Array<ArrayBuffer> {
    if (!Number.isInteger(length) || length < 1 || length > 32) {
      throw new CryptoContractError('malformed');
    }

    try {
      return this.crypto.getRandomValues(new Uint8Array(length));
    } catch {
      throw new CryptoContractError('crypto-unavailable');
    }
  }

  async importDataKey(raw: Uint8Array): Promise<CryptoKey> {
    if (raw.length !== 32) {
      throw new CryptoContractError('key-invalid');
    }

    const copy = bytes(raw);

    try {
      const key = await this.crypto.subtle.importKey('raw', copy, { name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ]);

      return key;
    } catch {
      throw new CryptoContractError('crypto-unavailable');
    } finally {
      copy.fill(0);
    }
  }

  async seal(key: CryptoKey, context: DataContext, plaintext: Uint8Array): Promise<DataEnvelope> {
    this.assertKey(key);
    const parsed = dataContextSchema.safeParse(context);

    if (!parsed.success) {
      throw new CryptoContractError('malformed');
    }

    if (plaintext.length + lengthPrefixBytes > maxVaultPlaintextBytes) {
      throw new CryptoContractError('quota-exceeded');
    }

    const nonce = this.randomBytes(12);
    const copy = new Uint8Array(paddedLength(plaintext.length));

    new DataView(copy.buffer).setUint32(0, plaintext.length);
    copy.set(plaintext, lengthPrefixBytes);

    try {
      const result = await this.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: this.encoder.encode(dataAad(parsed.data, 2)), tagLength: 128 },
        key,
        copy,
      );

      return parseDataEnvelope({
        format: 'visomi.data',
        version: 2,
        algorithm: 'A256GCM',
        context: parsed.data,
        nonce: encodeBytes(nonce),
        ciphertext: encodeBytes(new Uint8Array(result)),
      });
    } catch {
      throw new CryptoContractError('crypto-unavailable');
    } finally {
      copy.fill(0);
    }
  }

  async open(key: CryptoKey, expected: DataContext, input: unknown): Promise<Uint8Array<ArrayBuffer>> {
    this.assertKey(key);
    const envelope = parseDataEnvelope(input);
    const parsed = dataContextSchema.safeParse(expected);

    if (!parsed.success) {
      throw new CryptoContractError('malformed');
    }

    const aad = dataAad(parsed.data, envelope.version);

    if (aad !== dataAad(envelope.context, envelope.version)) {
      throw new CryptoContractError('context-mismatch');
    }

    try {
      const result = await this.crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: decodeBytes(envelope.nonce, 12),
          additionalData: this.encoder.encode(aad),
          tagLength: 128,
        },
        key,
        decodeBytes(envelope.ciphertext, Math.floor((envelope.ciphertext.length * 6) / 8)),
      );

      if (envelope.version === 1) {
        return new Uint8Array(result);
      }

      const padded = new Uint8Array(result);

      try {
        const length = new DataView(result).getUint32(0);

        if (paddedLength(length) !== padded.length) {
          throw new CryptoContractError('integrity-failure');
        }

        return padded.slice(lengthPrefixBytes, lengthPrefixBytes + length);
      } finally {
        padded.fill(0);
      }
    } catch {
      throw new CryptoContractError('integrity-failure');
    }
  }

  async deriveWrappingKey(
    secret: VaultWrappingSecret,
    context: WrappingContext,
    salt: string,
    usages: KeyUsage[] = ['encrypt', 'decrypt'],
  ): Promise<CryptoKey> {
    const parsed = wrappingContextSchema.safeParse(context);

    if (!parsed.success || (secret instanceof Uint8Array && secret.length !== 32)) {
      throw new CryptoContractError('key-invalid');
    }

    const saltBytes = decodeBytes(salt, 32);

    try {
      let root: CryptoKey;

      if (secret instanceof Uint8Array) {
        const copy = bytes(secret);

        try {
          const imported = await this.crypto.subtle.importKey('raw', copy, 'HKDF', false, ['deriveKey']);

          root = imported;
        } finally {
          copy.fill(0);
        }
      } else {
        root = secret;
      }

      const key = await this.crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info: this.encoder.encode(wrappingAad(parsed.data)) },
        root,
        { name: 'AES-GCM', length: 256 },
        false,
        usages,
      );

      return key;
    } catch {
      throw new CryptoContractError('crypto-unavailable');
    }
  }

  async prepareWrap(
    secret: VaultWrappingSecret,
    context: WrappingContext,
    signal: AbortSignal,
  ): Promise<PreparedKeyWrap> {
    let salt: string;
    let aad: string;
    let key: CryptoKey | undefined;
    let deadline = Infinity;
    let discarded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      signal.throwIfAborted();
      salt = encodeBytes(this.randomBytes(32));
      aad = wrappingAad(context);
      const derived = await this.deriveWrappingKey(secret, context, salt, ['encrypt']);

      key = derived;
      signal.throwIfAborted();
    } finally {
      if (secret instanceof Uint8Array) {
        secret.fill(0);
      }
    }

    const discard = () => {
      discarded = true;
      key = undefined;
      clearTimeout(timer);
      signal.removeEventListener('abort', discard);
    };
    const matches = (binding: WrappingContext) => {
      if (Date.now() >= deadline) {
        discard();
      }

      return Boolean(key && !signal.aborted && wrappingAad(binding) === aad);
    };

    signal.addEventListener('abort', discard, { once: true });

    return {
      matches,
      discard,
      expireAt: (expiresAt) => {
        if (!key || expiresAt >= deadline) {
          return;
        }

        deadline = expiresAt;
        clearTimeout(timer);

        if (Date.now() >= deadline) {
          discard();
        } else {
          timer = setTimeout(discard, deadline - Date.now());
        }
      },
      wrap: async (raw, binding) => {
        const ready = key;

        if (!ready || !matches(binding)) {
          throw new VaultError('stale-operation');
        }

        key = undefined;
        const copy = bytes(raw);

        try {
          const wrapped = await this.wrapWithKey(ready, salt, copy, binding);

          signal.throwIfAborted();

          if (discarded || Date.now() >= deadline) {
            throw new VaultError('stale-operation');
          }

          return wrapped;
        } finally {
          discard();
          copy.fill(0);
        }
      },
    };
  }

  async wrap(secret: VaultWrappingSecret, rawDataKey: Uint8Array, context: WrappingContext): Promise<WrappedKey> {
    if (rawDataKey.length !== 32) {
      throw new CryptoContractError('key-invalid');
    }

    const parsed = wrappingContextSchema.safeParse(context);

    if (!parsed.success) {
      throw new CryptoContractError('malformed');
    }

    const salt = encodeBytes(this.randomBytes(32));
    const copy = bytes(rawDataKey);

    try {
      const key = await this.deriveWrappingKey(secret, parsed.data, salt, ['encrypt']);

      const wrapped = await this.wrapWithKey(key, salt, copy, parsed.data);

      return wrapped;
    } finally {
      copy.fill(0);
    }
  }

  /** Caller owns the returned transient DEK bytes and must erase them after import/wrapping. */
  async unwrap(
    secret: VaultWrappingSecret,
    expected: WrappingContext,
    input: unknown,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const envelope = wrappedKeySchema.safeParse(input);
    const binding = wrappingContextSchema.safeParse(expected);

    if (!envelope.success || !binding.success) {
      throw new CryptoContractError('malformed');
    }

    if (wrappingAad(envelope.data.context) !== wrappingAad(binding.data)) {
      throw new CryptoContractError('context-mismatch');
    }

    const value = envelope.data;
    const key = await this.deriveWrappingKey(secret, binding.data, value.salt);

    try {
      const plaintext = await this.crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: decodeBytes(value.nonce, 12),
          additionalData: this.encoder.encode(wrappingAad(binding.data)),
          tagLength: 128,
        },
        key,
        decodeBytes(value.ciphertext, 48),
      );

      return new Uint8Array(plaintext);
    } catch {
      throw new CryptoContractError('integrity-failure');
    }
  }

  private async wrapWithKey(
    key: CryptoKey,
    salt: string,
    rawDataKey: Uint8Array<ArrayBuffer>,
    context: WrappingContext,
  ): Promise<WrappedKey> {
    if (rawDataKey.length !== 32) {
      throw new CryptoContractError('key-invalid');
    }

    const parsed = wrappingContextSchema.safeParse(context);

    if (!parsed.success) {
      throw new CryptoContractError('malformed');
    }

    const nonce = this.randomBytes(12);

    try {
      const ciphertext = await this.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: this.encoder.encode(wrappingAad(parsed.data)), tagLength: 128 },
        key,
        rawDataKey,
      );
      const result = wrappedKeySchema.safeParse({
        format: 'visomi.wrap',
        version: 1,
        algorithm: 'A256GCM',
        kdf: 'HKDF-SHA-256',
        context: parsed.data,
        salt,
        nonce: encodeBytes(nonce),
        ciphertext: encodeBytes(new Uint8Array(ciphertext)),
      });

      if (!result.success) {
        throw new CryptoContractError('malformed');
      }

      return result.data;
    } catch (error) {
      if (error instanceof CryptoContractError) {
        throw error;
      }

      throw new CryptoContractError('crypto-unavailable');
    }
  }

  private assertKey(key: CryptoKey) {
    const algorithm = key?.algorithm as Partial<AesKeyAlgorithm> | undefined;

    if (
      key?.type !== 'secret' ||
      key.extractable ||
      algorithm?.name !== 'AES-GCM' ||
      algorithm.length !== 256 ||
      !key.usages.includes('encrypt') ||
      !key.usages.includes('decrypt')
    ) {
      throw new CryptoContractError('key-invalid');
    }
  }
}
