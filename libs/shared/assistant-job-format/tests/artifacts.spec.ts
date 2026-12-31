import { beforeAll, expect, test, vi } from 'vitest';

import format from '../fixtures/format-v1.json';
import handoff from '../fixtures/handoff-v1.json';
import {
  AssistantJobFormatError,
  clearOwnedBytes,
  createHandoffReceiver,
  generateJobRoot,
  importJobRoot,
  maxRoundArtifactBytes,
  openHandoffReceipt,
  openRoundArtifact,
  sealHandoffReceipt,
  sealRoundArtifact,
  unwrapJobRoot,
  wrapJobRoot,
  type HandoffContext,
  type HandoffReceiptContext,
  type JobRoot,
  type RoundArtifactContext,
} from '../src/index';

import { fromBase64url, fromHex } from './vectors';

const crypto = globalThis.crypto;
const scope = { accountId: format.context.accountId, jobId: format.context.jobId };
const anotherId = 'aaaaaaaa-0000-4000-8000-000000000099';
const anotherDigest = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const spki = fromBase64url(handoff.receiverSpki);
const ciphertext = fromBase64url(handoff.ciphertext);
let root: JobRoot;
let privateKey: CryptoKey;

beforeAll(async () => {
  const importedRoot = await importJobRoot(crypto, fromHex(format.rootHex));
  const receivingKey = await crypto.subtle.importKey(
    'pkcs8',
    fromBase64url(handoff.receiverPrivatePkcs8),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt'],
  );

  root = importedRoot;
  privateKey = receivingKey;
});

test('generates independent roots, imports a nonextractable handle and clears owned bytes', async () => {
  const raw = generateJobRoot(crypto);
  const next = generateJobRoot(crypto);

  expect(raw).toHaveLength(32);
  expect(raw.some((byte, index) => byte !== next[index])).toBe(true);
  const importKey = vi.spyOn(crypto.subtle, 'importKey');

  try {
    await importJobRoot(crypto, raw);

    const key = await importKey.mock.results[0]?.value;

    expect(key?.extractable).toBe(false);
    expect(key?.usages).toEqual(['deriveKey']);
  } finally {
    importKey.mockRestore();
  }
  expect(raw.some((byte) => byte !== 0)).toBe(true);
  clearOwnedBytes(raw);
  clearOwnedBytes(next);
  expect(raw.every((byte) => byte === 0) && next.every((byte) => byte === 0)).toBe(true);

  await expect(importJobRoot(crypto, new Uint8Array(31))).rejects.toThrow(AssistantJobFormatError);
});

const round = { ...scope, round: 2, manifestDigest: format.manifest.digest };
const roundCases: [RoundArtifactContext, RoundArtifactContext][] = [
  [
    { ...round, purpose: 'change-request', priorResultRevision: 1 },
    { ...round, purpose: 'change-request', priorResultRevision: 2 },
  ],
  [
    { ...round, purpose: 'checkpoint', step: 1 },
    { ...round, purpose: 'checkpoint', step: 2 },
  ],
  [
    { ...round, purpose: 'result', resultRevision: 1 },
    { ...round, purpose: 'result', resultRevision: 2 },
  ],
];

test.each(roundCases)('authenticates $purpose and its expected coordinates', async (context, changed) => {
  const plaintext = new Uint8Array([0, 5, 8]);
  const sealed = await sealRoundArtifact(crypto, root, context, plaintext);
  const resealed = await sealRoundArtifact(crypto, root, context, plaintext);

  expect(sealed.subarray(1, 17).some((byte, index) => byte !== resealed[1 + index])).toBe(true);
  expect(sealed.subarray(17, 29).some((byte, index) => byte !== resealed[17 + index])).toBe(true);
  const opened = await openRoundArtifact(crypto, root, context, sealed);

  expect(opened.length === plaintext.length && opened.every((byte, index) => byte === plaintext[index])).toBe(true);

  const foreign: RoundArtifactContext = { ...round, purpose: 'checkpoint', step: 1 };
  const wrongPurpose: RoundArtifactContext =
    context.purpose === 'checkpoint' ? { ...round, purpose: 'result', resultRevision: 1 } : foreign;
  const contexts = [
    changed,
    { ...context, accountId: anotherId },
    { ...context, jobId: anotherId },
    { ...context, manifestDigest: anotherDigest },
    { ...context, round: 3 },
    wrongPurpose,
  ];

  for (const expected of contexts) {
    await expect(openRoundArtifact(crypto, root, expected, sealed)).rejects.toThrow(AssistantJobFormatError);
  }
});

test('normalizes malformed coordinates and Web Crypto authentication failures to one error', async () => {
  const context = { ...round, purpose: 'result', resultRevision: 1 } as const;
  const sealed = await sealRoundArtifact(crypto, root, context, new Uint8Array());
  const corrupt = Uint8Array.from(sealed);

  corrupt[corrupt.length - 1] ^= 1;
  const cases = [
    openRoundArtifact(crypto, root, { ...context, accountId: scope.accountId.toUpperCase() }, sealed),
    openRoundArtifact(crypto, root, { ...context, resultRevision: 1.5 }, sealed),
    openRoundArtifact(crypto, root, { ...context, resultRevision: 2_147_483_648 }, sealed),
    openRoundArtifact(crypto, root, { ...context, round: 7 }, sealed),
    openRoundArtifact(crypto, root, context, corrupt),
    openRoundArtifact(crypto, root, context, sealed.slice(0, -1)),
    sealRoundArtifact(crypto, root, context, new Uint8Array(maxRoundArtifactBytes + 1)),
  ];

  const failures = await Promise.allSettled(cases);

  for (const failure of failures) {
    const error: unknown = failure.status === 'rejected' ? failure.reason : undefined;

    expect(
      error instanceof AssistantJobFormatError &&
        error.message === 'Invalid assistant job data.' &&
        !('cause' in error),
    ).toBe(true);
  }
});

test('authenticates the exact empty receipt and every live receipt coordinate', async () => {
  const context = handoff.context;
  const sealed = await sealHandoffReceipt(crypto, root, context);

  expect(sealed).toHaveLength(45);

  await expect(openHandoffReceipt(crypto, root, context, sealed)).resolves.toBeUndefined();

  const changes: Partial<HandoffReceiptContext>[] = [
    { accountId: anotherId },
    { jobId: anotherId },
    { runId: anotherId },
    { offerId: anotherId },
    { phoneChallenge: anotherDigest },
    { keyFingerprint: anotherDigest },
    { manifestDigest: anotherDigest },
  ];

  for (const change of changes) {
    await expect(openHandoffReceipt(crypto, root, { ...context, ...change }, sealed)).rejects.toThrow(
      AssistantJobFormatError,
    );
  }
});

test('binds every expected handoff field and rejects a different key or altered ciphertext', async () => {
  const context = handoff.context;
  const changes: Partial<HandoffContext>[] = [
    { environment: 'other' },
    { release: 'fixture.2' },
    { accountId: anotherId },
    { jobId: anotherId },
    { round: 3 },
    { runId: anotherId },
    { offerId: anotherId },
    { expiresAt: context.expiresAt + 1 },
    { phoneChallenge: anotherDigest },
    { keyFingerprint: anotherDigest },
    { manifestDigest: anotherDigest },
  ];

  for (const change of changes) {
    await expect(unwrapJobRoot(crypto, privateKey, { ...context, ...change }, ciphertext)).rejects.toThrow(
      AssistantJobFormatError,
    );
  }
  const changed = Uint8Array.from(ciphertext);

  changed[100] ^= 1;

  await expect(unwrapJobRoot(crypto, privateKey, context, changed)).rejects.toThrow(AssistantJobFormatError);

  await expect(unwrapJobRoot(crypto, privateKey, context, ciphertext.slice(0, -1))).rejects.toThrow(
    AssistantJobFormatError,
  );

  await expect(
    wrapJobRoot(crypto, fromHex(format.rootHex), { ...context, keyFingerprint: anotherDigest }, spki),
  ).rejects.toThrow(AssistantJobFormatError);

  const receiver = await createHandoffReceiver(crypto);

  expect(receiver.privateKey.extractable).toBe(false);

  await expect(unwrapJobRoot(crypto, receiver.privateKey, context, ciphertext)).rejects.toThrow(
    AssistantJobFormatError,
  );

  const raw = fromHex(format.rootHex);
  const binding = { ...context, keyFingerprint: receiver.keyFingerprint };
  const wrapped = await wrapJobRoot(crypto, raw, binding, receiver.spki);
  const unwrapped = await unwrapJobRoot(crypto, receiver.privateKey, binding, wrapped);

  expect(unwrapped.every((byte, index) => byte === raw[index])).toBe(true);
  clearOwnedBytes(unwrapped);
  clearOwnedBytes(raw);
});

test('rejects an authenticated OAEP plaintext of a different length and a different label version', async () => {
  const publicKey = await crypto.subtle.importKey('spki', spki, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, [
    'encrypt',
  ]);
  const label = new TextEncoder().encode(handoff.label);
  const wrongVersion = new TextEncoder().encode(handoff.label.replace(',1,', ',2,'));
  const wrongFormat = new TextEncoder().encode(handoff.label.replace('job-handoff', 'job-other'));
  const cases = [
    { label, raw: new Uint8Array(31).fill(1) },
    { label: wrongVersion, raw: fromHex(format.rootHex) },
    { label: wrongFormat, raw: fromHex(format.rootHex) },
  ];

  for (const value of cases) {
    const wrong = await crypto.subtle.encrypt({ name: 'RSA-OAEP', label: value.label }, publicKey, value.raw);

    await expect(unwrapJobRoot(crypto, privateKey, handoff.context, new Uint8Array(wrong))).rejects.toThrow(
      AssistantJobFormatError,
    );
  }
});
