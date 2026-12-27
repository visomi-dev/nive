import { readFileSync } from 'node:fs';
import { createDecipheriv, hkdfSync, webcrypto } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';
import {
  dataAad,
  dataEnvelopeSchema,
  deserializeDataEnvelope,
  parseDataEnvelope,
  serializeDataEnvelope,
  wrappingAad,
  wrappedKeySchema,
  type DataEnvelope,
  type WrappedKey,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import { deviceCustodyContext } from '../vault/device-custody';

import { decodeBytes, encodeBytes, WebCryptoCipher } from './cipher';

type WrappingVector = { wrappingAad: string; derivedWrappingKeyHex: string; wrapped: WrappedKey };

const vectors = JSON.parse(
  readFileSync(new URL('../../../../../../shared/db/fixtures/crypto-v1.json', import.meta.url), 'utf8'),
) as {
  dataKeyHex: string;
  secretHex: string;
  plaintextHex: string;
  dataAad: string;
  wrappingAad: string;
  derivedWrappingKeyHex: string;
  data: DataEnvelope;
  wrapped: WrappedKey;
  household: WrappingVector;
  custody: WrappingVector;
  missingUse: unknown;
  wrongUse: WrappedKey;
};
const cipher = new WebCryptoCipher(webcrypto as unknown as Crypto);
const data = dataEnvelopeSchema.parse(vectors.data);
const wrapped = wrappedKeySchema.parse(vectors.wrapped);
const rawKey = Uint8Array.from(Buffer.from(vectors.dataKeyHex, 'hex'));
const secret = Uint8Array.from(Buffer.from(vectors.secretHex, 'hex'));
const plaintext = Uint8Array.from(Buffer.from(vectors.plaintextHex, 'hex'));

const matrix = JSON.parse(
  readFileSync(new URL('../../../../../../shared/db/fixtures/data-matrix-v2.json', import.meta.url), 'utf8'),
) as { id: string; dataKeyHex: string; plaintextHex: string; aad: string; serialized: string }[];
const matrixById = Object.fromEntries(matrix.map((vector) => [vector.id, vector]));

type NegativeCase = { id: string; overrides?: object; parse: string; open: string };
const negative = JSON.parse(
  readFileSync(new URL('../../../../../../shared/db/fixtures/negative-v1.json', import.meta.url), 'utf8'),
) as {
  data: (NegativeCase & { base: string; expected?: string })[];
  wraps: NegativeCase[];
};

function decryptWithNode(
  key: Uint8Array,
  aad: string,
  { nonce, ciphertext }: Pick<DataEnvelope, 'nonce' | 'ciphertext'>,
) {
  const encrypted = Buffer.from(ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'));

  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(encrypted.subarray(-16));

  return Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]);
}

describe('WebCrypto protocol reference against independent public vectors', () => {
  it.each([vectors.household, vectors.custody])(
    'opens the independent $wrapped.context.key.domain Household vector',
    async (vector) => {
      const envelope = wrappedKeySchema.parse(vector.wrapped);
      const derived = Buffer.from(hkdfSync('sha256', secret, decodeBytes(envelope.salt, 32), vector.wrappingAad, 32));

      expect(wrappingAad(envelope.context)).toBe(vector.wrappingAad);
      expect(derived.toString('hex')).toBe(vector.derivedWrappingKeyHex);
      expect(decryptWithNode(derived, vector.wrappingAad, envelope)).toEqual(Buffer.from(rawKey));

      await expect(cipher.unwrap(secret, envelope.context, envelope)).resolves.toEqual(rawKey);
    },
  );

  it('binds Household resource and device custody separately and rejects missing or changed use', async () => {
    const { household, custody, missingUse, wrongUse } = vectors;
    const binding = household.wrapped.context;

    expect(deviceCustodyContext(binding)).toEqual(custody.wrapped.context);
    expect(custody.derivedWrappingKeyHex).not.toBe(household.derivedWrappingKeyHex);
    expect(wrappedKeySchema.safeParse(missingUse).success).toBe(false);

    await expect(cipher.unwrap(secret, binding, missingUse)).rejects.toMatchObject({ code: 'malformed' });

    await expect(cipher.unwrap(secret, binding, wrongUse)).rejects.toMatchObject({ code: 'context-mismatch' });

    await expect(cipher.unwrap(secret, wrongUse.context, wrongUse)).rejects.toMatchObject({
      code: 'integrity-failure',
    });
  });

  it.each(matrix)('matches canonical data framing and opens $id in both APIs', async (vector) => {
    const envelope = deserializeDataEnvelope(vector.serialized);
    const key = Buffer.from(vector.dataKeyHex, 'hex');

    expect(serializeDataEnvelope(envelope)).toBe(vector.serialized);
    expect(dataAad(envelope.context)).toBe(vector.aad);
    const padded = decryptWithNode(key, vector.aad, envelope);

    expect(padded.readUInt32BE()).toBe(vector.plaintextHex.length / 2);
    expect(padded.subarray(4, 4 + padded.readUInt32BE()).toString('hex')).toBe(vector.plaintextHex);

    const operational = await cipher.importDataKey(key);
    const opened = await cipher.open(operational, envelope.context, envelope);

    expect(Buffer.from(opened).toString('hex')).toBe(vector.plaintextHex);
  });

  it.each(negative.data)('reports the expected data failures for $id', async (vector) => {
    const base = matrixById[vector.base];
    const envelope = deserializeDataEnvelope(base.serialized);
    const expected = vector.expected ? deserializeDataEnvelope(matrixById[vector.expected].serialized) : envelope;
    const input = { ...envelope, ...vector.overrides };
    const wire = JSON.stringify(input);

    if (vector.parse === 'ok') {
      expect(parseDataEnvelope(input)).toEqual(input);
      expect(deserializeDataEnvelope(wire)).toEqual(input);
    } else {
      expect(() => parseDataEnvelope(input)).toThrow(expect.objectContaining({ code: vector.parse }));
      expect(() => deserializeDataEnvelope(wire)).toThrow(expect.objectContaining({ code: vector.parse }));
    }

    const raw = Buffer.from(base.dataKeyHex, 'hex');
    const key = await cipher.importDataKey(raw);

    await expect(cipher.open(key, expected.context, input)).rejects.toMatchObject({ code: vector.open });

    if (vector.open === 'integrity-failure') {
      expect(() => decryptWithNode(raw, base.aad, input)).toThrow();
    }
  });

  it.each(negative.wraps)('reports the expected wrapping failures for $id', async (vector) => {
    const input = { ...wrapped, ...vector.overrides };

    expect(wrappedKeySchema.safeParse(input).success).toBe(vector.parse === 'ok');

    await expect(cipher.unwrap(secret, wrapped.context, input)).rejects.toMatchObject({ code: vector.open });

    if (vector.open !== 'integrity-failure') {
      return;
    }

    const key = Buffer.from(vectors.derivedWrappingKeyHex, 'hex');

    expect(() => decryptWithNode(key, vectors.wrappingAad, input)).toThrow();
  });

  it('snapshots transient wrapping inputs before asynchronous derivation', async () => {
    const localKey = Uint8Array.from(rawKey);
    const localSecret = Uint8Array.from(secret);
    const pending = cipher.wrap(localSecret, localKey, wrapped.context);

    localKey.fill(0);
    localSecret.fill(0);
    const envelope = await pending;
    const recovered = await cipher.unwrap(secret, wrapped.context, envelope);

    expect(recovered).toEqual(rawKey);
    recovered.fill(0);
  });
  it('consumes the prepared wrapping key only for the exact binding and generation', async () => {
    const input = Uint8Array.from(secret);
    const context = wrapped.context;
    const prepared = await cipher.prepareWrap(input, context, new AbortController().signal);
    const otherGeneration = { ...context, key: { ...context.key, generation: context.key.generation + 1 } };
    const otherDevice = { ...context, deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };

    expect(input).toEqual(new Uint8Array(32));
    expect(prepared.matches(otherDevice)).toBe(false);

    await expect(prepared.wrap(rawKey, otherGeneration)).rejects.toMatchObject({ code: 'stale-operation' });

    expect(prepared.matches(context)).toBe(true);

    const pending = prepared.wrap(rawKey, context);

    expect(prepared.matches(context)).toBe(false);

    await expect(prepared.wrap(rawKey, context)).rejects.toMatchObject({ code: 'stale-operation' });

    const envelope = await pending;
    const unwrapped = await cipher.unwrap(secret, context, envelope);

    expect(unwrapped).toEqual(rawKey);
    unwrapped.fill(0);
  });

  it.each(['lock', 'navigation', 'logout or session change', 'cancel', 'expiry'])(
    'discards the wrapping capability on %s',
    async (reason) => {
      const vault = new AbortController();
      const page = new AbortController();
      const session = new AbortController();
      const signal = AbortSignal.any([vault.signal, page.signal, session.signal]);
      const context = wrapped.context;
      const prepared = await cipher.prepareWrap(Uint8Array.from(secret), context, signal);

      if (reason === 'expiry') {
        vi.useFakeTimers();

        try {
          prepared.expireAt(Date.now() + 100);

          await vi.advanceTimersByTimeAsync(100);
        } finally {
          vi.useRealTimers();
        }
      } else if (reason === 'cancel') {
        prepared.discard();
      } else {
        const sources = { lock: vault, navigation: page, 'logout or session change': session } as const;

        sources[reason as keyof typeof sources].abort();
      }

      expect(prepared.matches(context)).toBe(false);

      await expect(prepared.wrap(rawKey, context)).rejects.toMatchObject({ code: 'stale-operation' });
    },
  );

  it('wipes the PRF bytes if cancellation wins during key preparation', async () => {
    const controller = new AbortController();
    const input = Uint8Array.from(secret);
    const pending = cipher.prepareWrap(input, wrapped.context, controller.signal);

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    expect(input).toEqual(new Uint8Array(32));
  });

  it('matches exact AAD, ciphertext and HKDF wrapping bytes from Node cipher APIs', async () => {
    expect(dataAad(data.context)).toBe(vectors.dataAad);
    expect(wrappingAad(wrapped.context)).toBe(vectors.wrappingAad);
    const independent = Buffer.from(
      hkdfSync('sha256', secret, Buffer.from(wrapped.salt, 'base64url'), Buffer.from(vectors.wrappingAad), 32),
    );

    expect(independent.toString('hex')).toBe(vectors.derivedWrappingKeyHex);
    const key = await cipher.importDataKey(rawKey);
    const opened = await cipher.open(key, data.context, data);
    const unwrapped = await cipher.unwrap(secret, wrapped.context, wrapped);

    expect(opened).toEqual(plaintext);
    expect(unwrapped).toEqual(rawKey);
    expect(key.extractable).toBe(false);

    await expect(webcrypto.subtle.exportKey('raw', key as webcrypto.CryptoKey)).rejects.toThrow();

    opened.fill(0);
    unwrapped.fill(0);
    independent.fill(0);
  });

  it('seals fresh nonces and can be decrypted by the independent Node API without altering inputs', async () => {
    const key = await cipher.importDataKey(rawKey);
    const first = await cipher.seal(key, data.context, plaintext);
    const second = await cipher.seal(key, data.context, plaintext);

    expect(first.nonce).not.toBe(second.nonce);
    expect(first.version).toBe(2);
    const padded = decryptWithNode(rawKey, dataAad(first.context), first);

    expect(padded.length).toBe(4096);
    expect(padded.readUInt32BE()).toBe(plaintext.length);
    expect(padded.subarray(4, 4 + plaintext.length)).toEqual(Buffer.from(plaintext));

    await expect(cipher.open(key, data.context, { ...first, version: 1 })).rejects.toMatchObject({
      code: 'unsupported-version',
    });

    expect(rawKey).toEqual(new Uint8Array(32).fill(7));
    expect(secret).toEqual(new Uint8Array(32).fill(9));
  });

  it('round-trips canonical transport and rejects alternate JSON encodings', () => {
    const wire = serializeDataEnvelope(data);

    expect(deserializeDataEnvelope(wire)).toEqual(data);
    expect(() => deserializeDataEnvelope(` ${wire}`)).toThrow();
    expect(() => deserializeDataEnvelope(wire.replace('"version":2', '"version":2,"version":2'))).toThrow();
    expect(() => deserializeDataEnvelope('{synthetic-private-marker')).toThrow('malformed');
    expect(() => deserializeDataEnvelope('x'.repeat(1_410_001))).toThrow('quota-exceeded');
    expect(wire).not.toContain(Buffer.from(plaintext).toString('utf8'));
  });

  it.each([
    { context: { ...data.context, key: { ...data.context.key, generation: 2 } } },
    { context: { ...data.context, revision: 2 } },
    { context: { ...data.context, schemaVersion: 2 } },
    { context: { ...data.context, objectId: wrapped.context.deviceId } },
  ])('rejects substituted context before returning plaintext: %j', async (override) => {
    const key = await cipher.importDataKey(rawKey);

    await expect(cipher.open(key, data.context, { ...data, ...override })).rejects.toMatchObject({
      code: 'context-mismatch',
    });

    await expect(cipher.open(key, override.context, { ...data, ...override })).rejects.toMatchObject({
      code: 'integrity-failure',
    });
  });

  it.each([
    { algorithm: 'AES-CBC' },
    { ciphertext: 'A' },
    { plaintext: 'synthetic-private-marker' },
    { context: { ...data.context, target: { ...data.context.target, tenantId: wrapped.context.deviceId } } },
  ])('fails closed on malformed or unsupported envelopes: %j', async (override) => {
    const key = await cipher.importDataKey(rawKey);

    await expect(cipher.open(key, data.context, { ...data, ...override })).rejects.toThrow();
  });

  it('requires non-extractable AES-256 operational keys and enforces payload bounds', async () => {
    const extractable = await webcrypto.subtle.importKey('raw', rawKey, 'AES-GCM', true, ['encrypt', 'decrypt']);

    await expect(cipher.seal(extractable as CryptoKey, data.context, plaintext)).rejects.toMatchObject({
      code: 'key-invalid',
    });

    await expect(cipher.importDataKey(new Uint8Array(31))).rejects.toMatchObject({ code: 'key-invalid' });

    const key = await cipher.importDataKey(rawKey);

    await expect(cipher.seal(key, data.context, new Uint8Array(1_048_573))).rejects.toMatchObject({
      code: 'quota-exceeded',
    });

    const maximum = new Uint8Array(1_048_572).fill(42);
    const envelope = await cipher.seal(key, data.context, maximum);
    const result = await cipher.open(key, data.context, envelope);

    expect(result).toEqual(maximum);
    result.fill(0);
  });

  it.each([
    [0, 4096],
    [4092, 4096],
    [4093, 8192],
    [8188, 8192],
    [8189, 16384],
  ])('pads %i payload bytes to the %i-byte bucket before the tag', async (length, bucket) => {
    const key = await cipher.importDataKey(rawKey);
    const input = new Uint8Array(length).fill(42);
    const envelope = await cipher.seal(key, data.context, input);

    expect(Buffer.from(envelope.ciphertext, 'base64url').length).toBe(bucket + 16);

    await expect(cipher.open(key, data.context, envelope)).resolves.toEqual(input);
  });

  it('wraps only raw 32-byte DEKs and binds owner/device/method/origin and generations', async () => {
    const created = await cipher.wrap(secret, rawKey, wrapped.context);
    const opened = await cipher.unwrap(secret, wrapped.context, created);

    expect(opened).toEqual(rawKey);
    opened.fill(0);

    for (const field of ['ownerId', 'deviceId', 'methodId', 'origin'] as const) {
      const expected = {
        ...wrapped.context,
        [field]: field === 'origin' ? 'https://other.example.test' : data.context.objectId,
      };

      await expect(cipher.unwrap(secret, expected, wrapped)).rejects.toMatchObject({ code: 'context-mismatch' });
    }

    await expect(cipher.unwrap(new Uint8Array(32), wrapped.context, wrapped)).rejects.toMatchObject({
      code: 'integrity-failure',
    });

    await expect(cipher.wrap(secret, new Uint8Array(31), wrapped.context)).rejects.toMatchObject({
      code: 'key-invalid',
    });

    await expect(cipher.deriveWrappingKey(new Uint8Array(31), wrapped.context, wrapped.salt)).rejects.toMatchObject({
      code: 'key-invalid',
    });

    const invalid = { ...wrapped.context, method: 'password' } as unknown as WrappingContext;

    await expect(cipher.wrap(secret, rawKey, invalid)).rejects.toMatchObject({ code: 'malformed' });
  });

  it('rejects non-canonical binary aliases and unavailable crypto with static errors', () => {
    expect(() => new WebCryptoCipher(undefined as unknown as Crypto)).toThrow('crypto-unavailable');
    expect(() => decodeBytes(`${wrapped.salt.slice(0, -1)}B`, 32)).toThrow('malformed');
    expect(() => decodeBytes(`${wrapped.salt}=`, 32)).toThrow('malformed');
    expect(encodeBytes(decodeBytes(wrapped.salt, 32))).toBe(wrapped.salt);
    expect(() => cipher.randomBytes(33)).toThrow('malformed');
  });
});
