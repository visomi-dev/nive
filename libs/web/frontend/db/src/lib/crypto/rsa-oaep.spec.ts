import { expect, it } from 'vitest';

import { restoreRsaOaepPlaintext } from './rsa-oaep';

it.each([1, 2])('restores %i leading zero bytes and clears the shorter plaintext', (missing) => {
  const plaintext = new Uint8Array(4 - missing).fill(7);
  const expected = new Uint8Array(4).fill(7, missing);

  expect(restoreRsaOaepPlaintext(plaintext.buffer, 4)).toEqual(expected);
  expect(plaintext).toEqual(new Uint8Array(4 - missing));
});

it('returns the same buffer for an exact-length plaintext', () => {
  const plaintext = new Uint8Array([0, 0, 1, 0]);
  const restored = restoreRsaOaepPlaintext(plaintext.buffer, 4);

  expect(restored.buffer).toBe(plaintext.buffer);
  expect(restored).toEqual(new Uint8Array([0, 0, 1, 0]));
});

it.each([0, 5])('rejects a %i-byte plaintext and clears its buffer', (length) => {
  const plaintext = new Uint8Array(length).fill(7);

  expect(() => restoreRsaOaepPlaintext(plaintext.buffer, 4)).toThrow(expect.objectContaining({ code: 'key-invalid' }));
  expect(plaintext).toEqual(new Uint8Array(length));
});
