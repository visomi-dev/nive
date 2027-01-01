import { readFileSync } from 'node:fs';

import {
  dataAad,
  dataEnvelopeSchema,
  deviceChallengeSchema,
  deviceDeliverySchema,
  keyDomainId,
  legacyVaultProduct,
  niveVaultProduct,
  wrappingAad,
  wrappedKeySchema,
} from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { WebCryptoCipher } from '../src/lib/crypto/cipher';
import { readRecoveryText, writeRecoveryText } from '../src/lib/vault/recovery-text';

function fixture(name: string) {
  return z
    .object({
      data: dataEnvelopeSchema,
      wrapped: wrappedKeySchema,
      dataKeyHex: z.string(),
      secretHex: z.string(),
      plaintextHex: z.string(),
      dataAad: z.string(),
      wrappingAad: z.string(),
    })
    .parse(JSON.parse(readFileSync(new URL(`../../../../shared/db/fixtures/${name}`, import.meta.url), 'utf8')));
}

const legacy = fixture('crypto-v1.json');
const nive = fixture('crypto-nive-v1.json');
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const fileFor = (value: string) => new File([value], 'nive-recovery.txt', { type: 'text/plain' });

it.each([
  [legacy, nive],
  [nive, legacy],
])('opens authenticated reference bytes only for their own product', async (value, other) => {
  const cipher = new WebCryptoCipher(crypto);
  const key = await cipher.importDataKey(bytes(value.dataKeyHex));
  const secret = bytes(value.secretHex);
  const { data, wrapped } = value;
  const otherProduct = other.data.context.key.product;

  expect(dataAad(data.context)).toBe(value.dataAad);
  expect(wrappingAad(wrapped.context)).toBe(value.wrappingAad);

  await expect(cipher.open(key, data.context, data)).resolves.toEqual(bytes(value.plaintextHex));

  await expect(cipher.unwrap(secret, wrapped.context, wrapped)).resolves.toEqual(bytes(value.dataKeyHex));

  const dataContext = { ...data.context, key: { ...data.context.key, product: otherProduct } };
  const wrappingContext = { ...wrapped.context, key: { ...wrapped.context.key, product: otherProduct } };

  expect(keyDomainId(wrapped.context.ownerId, wrappingContext.key)).not.toBe(
    keyDomainId(wrapped.context.ownerId, wrapped.context.key),
  );

  await expect(cipher.open(key, dataContext, data)).rejects.toMatchObject({ code: 'context-mismatch' });

  await expect(cipher.open(key, dataContext, { ...data, context: dataContext })).rejects.toMatchObject({
    code: 'integrity-failure',
  });

  await expect(cipher.unwrap(secret, wrappingContext, wrapped)).rejects.toMatchObject({ code: 'context-mismatch' });

  await expect(cipher.unwrap(secret, wrappingContext, { ...wrapped, context: wrappingContext })).rejects.toMatchObject({
    code: 'integrity-failure',
  });

  expect(
    dataEnvelopeSchema.safeParse({
      ...data,
      context: { ...dataContext, key: { ...dataContext.key, product: 'unknown' } },
    }).success,
  ).toBe(false);
});

it.each([legacyVaultProduct, niveVaultProduct])(
  'reads recovery text with implicit authenticated product %s',
  async (product) => {
    const {
      delivery: { binding },
      challenge,
    } = z
      .object({ delivery: deviceDeliverySchema, challenge: deviceChallengeSchema })
      .parse(
        JSON.parse(readFileSync(new URL('../../../../shared/db/fixtures/devices-v1.json', import.meta.url), 'utf8')),
      );
    const recipient = { ...binding, key: { ...binding.key, product } };
    const origin = legacy.wrapped.context.origin;
    const { file, passphrase } = await writeRecoveryText(
      origin,
      recipient,
      {
        deviceId: recipient.deviceId,
        signing: challenge.keys.signing,
      },
      { material: 'AQ', length: 1, pin: { checkpoint: 'A'.repeat(43), epoch: 1 } },
    );
    const text = await file.text();

    expect(text).not.toContain('Product:');
    expect(text).not.toContain(legacyVaultProduct);

    const read = (value: string, expected = recipient.key) =>
      readRecoveryText(fileFor(value), expected, recipient.ownerId, origin, passphrase);

    await expect(read(text)).resolves.toMatchObject({ bytes: new Uint8Array([1]), recipient });

    await expect(read(text.replace(/^(Owner: .+)$/m, `$1\nProduct: ${product}`))).resolves.toMatchObject({ recipient });

    await expect(
      read(text, { ...recipient.key, product: product === niveVaultProduct ? legacyVaultProduct : niveVaultProduct }),
    ).rejects.toMatchObject({ code: 'recovery-required' });
  },
);
