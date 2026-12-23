import { expect, it } from 'vitest';
import type { RecoveryCopy } from '@visomi-stack/shared-db';

import { readRecoveryCopy, writeRecoveryCopy } from '../src/lib/vault/recovery-copy';
import { effLargeWordlist } from '../src/lib/vault/eff-large-wordlist';
import { encodeBytes } from '../src/lib/crypto/cipher';

const ownerId = crypto.randomUUID();
const origin = 'https://vault.example.test';
const key = {
  product: 'synthetic',
  domain: 'private-resources',
  generation: 2,
  scope: { kind: 'resource', tenantId: crypto.randomUUID(), resourceId: crypto.randomUUID(), groupId: null },
} as const;
const random = (size: number) => encodeBytes(crypto.getRandomValues(new Uint8Array(size)));
const binding: Pick<RecoveryCopy, 'origin' | 'recipient' | 'signer' | 'membership'> = {
  origin,
  recipient: {
    key,
    ownerId,
    deviceId: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    challenge: random(32),
    fingerprint: random(32),
    encryption: random(422),
  },
  signer: { deviceId: crypto.randomUUID(), signing: random(91) },
  membership: { epoch: 4, checkpoint: random(32) },
};
const expected = { key, origin, ownerId };

it('generates 12 words, retains no words in the copy, and accepts case and whitespace', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const { copy, passphrase } = await writeRecoveryCopy(binding, bytes);
  const words = passphrase.split(' ');
  const normalized = `  ${words.join('   \t').toUpperCase()}  `;

  expect(words.length).toBe(12);
  expect(words.every((word) => effLargeWordlist.includes(word))).toBe(true);
  expect(JSON.stringify(copy).includes(passphrase)).toBe(false);

  await expect(readRecoveryCopy(copy, expected, normalized)).resolves.toEqual({
    bytes,
    recipient: binding.recipient,
    signer: binding.signer,
    pin: binding.membership,
  });

  const second = await writeRecoveryCopy(binding, bytes);

  expect(second.copy.salt).not.toBe(copy.salt);
  expect(second.copy.nonce).not.toBe(copy.nonce);

  await expect(readRecoveryCopy(copy, expected, second.passphrase)).rejects.toMatchObject({
    code: 'recovery-required',
  });
});

it('authenticates the enrolled identity, recipient pins, generation, checkpoint, epoch and origin', async () => {
  const { copy, passphrase } = await writeRecoveryCopy(binding, new Uint8Array([1, 2, 3, 4]));
  const changes = [
    { ...copy, origin: 'https://other.example.test' },
    { ...copy, recipient: { ...copy.recipient, ownerId: crypto.randomUUID() } },
    {
      ...copy,
      recipient: { ...copy.recipient, key: { ...key, scope: { ...key.scope, resourceId: crypto.randomUUID() } } },
    },
    { ...copy, recipient: { ...copy.recipient, key: { ...key, generation: 3 } } },
    { ...copy, recipient: { ...copy.recipient, deviceId: crypto.randomUUID() } },
    { ...copy, recipient: { ...copy.recipient, challenge: random(32) } },
    { ...copy, signer: { ...copy.signer, signing: random(91) } },
    { ...copy, membership: { ...copy.membership, epoch: 5 } },
    { ...copy, membership: { ...copy.membership, checkpoint: random(32) } },
  ];

  for (const altered of changes) {
    await expect(
      readRecoveryCopy(
        altered,
        {
          key: altered.recipient.key,
          ownerId: altered.recipient.ownerId,
          origin: altered.origin,
        },
        passphrase,
      ),
    ).rejects.toMatchObject({ code: 'recovery-required' });
  }
}, 30_000);
