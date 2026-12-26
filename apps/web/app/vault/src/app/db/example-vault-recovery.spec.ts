import {
  deviceChallengeSchema,
  verifyMembershipRecord,
  type DeviceChallenge,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  encodeBytes,
  generateRecoveryPassphrase,
  membershipCrypto,
  readRecoveryText,
  readRecoveryCopy,
  writeRecoveryText,
  WebCryptoDevices,
  type DeviceCustody,
} from '@visomi-stack/web-frontend-db';

import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { prepareCheckpointRecovery, readRecovery, recoverCheckpointApproval } from './example-vault-recovery';

const binding: WrappingContext = {
  origin: 'https://vault.example.test',
  ownerId: crypto.randomUUID(),
  deviceId: crypto.randomUUID(),
  method: 'passkey-prf',
  use: 'personal' as const,
  methodId: 'AQ',
  key: {
    product: 'synthetic',
    domain: 'notes',
    generation: 1,
    scope: { kind: 'resource', tenantId: crypto.randomUUID(), groupId: null, resourceId: crypto.randomUUID() },
  },
};

async function setup() {
  const devices = new WebCryptoDevices(crypto);
  const approver = await devices.createIdentity();
  const custody = {
    publicKeys: () => devices.publicKeys(approver),
    signMembership: devices.signMembership.bind(devices, approver),
  } as DeviceCustody;
  const api = {
    vault: async (_path: string, request: Pick<DeviceChallenge, 'deviceId' | 'keys'>) => ({
      format: 'visomi.device-enrollment',
      version: 1,
      key: binding.key,
      ownerId: binding.ownerId,
      requestId: crypto.randomUUID(),
      challenge: encodeBytes(crypto.getRandomValues(new Uint8Array(32))),
      expiresAt: new Date(Date.now() + 30000).toISOString(),
      ...request,
    }),
  } as DatabaseHttp;
  const keys = await custody.publicKeys();
  const request = { deviceId: binding.deviceId, keys };
  const raw = await api.vault('/synthetic', request);
  const proof = await devices.prove(approver, deviceChallengeSchema.parse(raw));
  const bootstrap = await custody.signMembership({
    ownerId: binding.ownerId,
    signer: binding.deviceId,
    key: binding.key,
    epoch: 1,
    previous: null,
    change: { kind: 'bootstrap', proof, memberKind: 'device' },
  });
  const runtime = membershipCrypto(crypto);
  const head = await verifyMembershipRecord(runtime, bootstrap);
  const dataKey = crypto.getRandomValues(new Uint8Array(32));
  const {
    copy,
    record,
    passphrase: words,
  } = await prepareCheckpointRecovery(api, '/synthetic', {} as VaultSession, {
    binding,
    custody,
    head,
    signal: new AbortController().signal,
    initialKey: dataKey,
  });
  const approval = record.payload.change;

  if (approval.kind !== 'approve') {
    throw new Error('Expected a recovery approval');
  }

  const verified = await verifyMembershipRecord(runtime, record, head);
  const signer = { deviceId: binding.deviceId, signing: keys.signing };
  const { bytes } = await readRecoveryCopy(copy, binding, words);
  const { file, passphrase } = await writeRecoveryText(binding.origin, copy.recipient, signer, {
    material: encodeBytes(bytes),
    length: bytes.length,
    pin: verified.pin,
  });

  bytes.fill(0);

  const text = await file.text();

  return {
    file,
    passphrase,
    approval,
    signer,
    devices,
    dataKey,
    text,
    pin: verified.pin,
    membership: { head: verified, records: [bootstrap, record] },
  };
}

// Allow the real 64 MiB Argon2id derivation budget used by the PIN tests, including repeated attempts on CI.
describe('user-held recovery text', () => {
  let fixture: Awaited<ReturnType<typeof setup>>;

  function importFile(content: BlobPart, name = 'synthetic.txt', type = 'text/plain', phrase = fixture.passphrase) {
    return readRecovery(new File([content], name, { type }), binding.key, binding.ownerId, binding.origin, phrase);
  }

  beforeAll(async () => {
    const prepared = await setup();

    fixture = prepared;
  }, 30_000);

  it('opens the signed delivery using the pins and nonextractable identity restored from UTF-8 text', async () => {
    const { approval, devices, file, signer, text, dataKey } = fixture;

    expect(file.type).toBe('text/plain');
    expect(text.startsWith('# Nive recovery key\n')).toBe(true);
    expect(text.includes('{')).toBe(false);
    expect(text).toContain('Format: visomi.vault-recovery.v4');
    expect(text.includes(fixture.passphrase)).toBe(false);

    const normalized = `  ${fixture.passphrase.toUpperCase().replaceAll(' ', '   \t')} \n`;
    const restored = await importFile(
      `\uFEFF${text.replaceAll('\n', '\r\n')}`,
      'synthetic.txt',
      'text/plain',
      normalized,
    );

    expect(restored.recipient).toEqual(approval.delivery.binding);
    expect(restored.signer).toEqual(signer);
    expect(restored.identity.encryption.privateKey.extractable).toBe(false);
    expect(restored.pin).toEqual(fixture.pin);

    const opened = await devices.open(restored.identity.encryption.privateKey, restored.recipient, approval.delivery);

    expect(opened).toEqual(dataKey);
  }, 30_000);

  it('requires the pinned recipient and original approver even when the roster verifies', async () => {
    const restored = await importFile(fixture.text);
    const options = {
      membership: fixture.membership,
      enrolled: true,
      signal: new AbortController().signal,
      generations: [],
    };
    const api = {} as DatabaseHttp;
    const accept = (authority: typeof restored) =>
      recoverCheckpointApproval(api, '/synthetic', authority, fixture.approval.proof, options);

    await expect(accept(restored)).resolves.toMatchObject({ deviceId: restored.recipient.deviceId });

    const challenge = encodeBytes(crypto.getRandomValues(new Uint8Array(32)));

    await expect(accept({ ...restored, recipient: { ...restored.recipient, challenge } })).rejects.toMatchObject({
      code: 'recovery-required',
    });

    await expect(
      accept({ ...restored, signer: { ...restored.signer, deviceId: crypto.randomUUID() } }),
    ).rejects.toMatchObject({ code: 'recovery-required' });

    const keys = await fixture.devices.publicKeys(restored.identity);

    await expect(accept({ ...restored, signer: { ...restored.signer, signing: keys.signing } })).rejects.toMatchObject({
      code: 'recovery-required',
    });
  }, 30_000);

  it('restores the generation and checkpoint from a v3 recovery file after rotation', async () => {
    const checkpoint = encodeBytes(crypto.getRandomValues(new Uint8Array(32)));
    const { ownerId, origin, key } = binding;
    const { bytes } = await readRecoveryText(
      new File([fixture.file], 'synthetic.txt', { type: 'text/plain' }),
      key,
      ownerId,
      origin,
      fixture.passphrase,
    );
    const text = fixture.text
      .replace('recovery.v4', 'recovery.v3')
      .replace(/^Salt: .+\nNonce: .+\n/m, '')
      .replace(/^Identity: .+$/m, `Identity: ${encodeBytes(bytes)}`)
      .replace('Generation: 1', 'Generation: 2')
      .replace(/^Checkpoint: .+$/m, `Checkpoint: ${checkpoint}`)
      .replace(/^Epoch: .+$/m, 'Epoch: 5');
    const file = new File([text], 'synthetic-v3.txt', { type: 'text/plain' });

    bytes.fill(0);

    const restored = await readRecovery(file, { ...key, generation: 2 }, ownerId, origin);

    expect(restored.legacy).toBe(true);
    expect(restored.pin).toEqual({ checkpoint, epoch: 5 });
    expect(restored.recipient.key).toEqual({ ...key, generation: 2 });

    await expect(readRecovery(file, key, ownerId, origin)).rejects.toMatchObject({ code: 'recovery-required' });
  }, 30_000);

  it('accepts the same signed recovery approval from a v3 file', async () => {
    const { ownerId, origin, key } = binding;
    const { bytes } = await readRecoveryText(
      new File([fixture.file], 'synthetic.txt', { type: 'text/plain' }),
      key,
      ownerId,
      origin,
      fixture.passphrase,
    );
    const text = fixture.text
      .replace('recovery.v4', 'recovery.v3')
      .replace(/^Salt: .+\nNonce: .+\n/m, '')
      .replace(/^Identity: .+$/m, `Identity: ${encodeBytes(bytes)}`);

    bytes.fill(0);

    const restored = await readRecovery(text, key, ownerId, origin);

    await expect(
      recoverCheckpointApproval({} as DatabaseHttp, '/synthetic', restored, fixture.approval.proof, {
        membership: fixture.membership,
        enrolled: true,
        signal: new AbortController().signal,
        generations: [],
      }),
    ).resolves.toMatchObject({ deviceId: restored.recipient.deviceId });
  }, 30_000);

  it('restores pasted recovery text with the same identity and pins as a file', async () => {
    const { approval, dataKey, devices, text } = fixture;
    const restored = await readRecovery(text, binding.key, binding.ownerId, binding.origin, fixture.passphrase);
    const fromFile = await importFile(text);

    expect(restored.pin).toEqual(fromFile.pin);
    expect(restored.recipient).toEqual(fromFile.recipient);
    expect(restored.signer).toEqual(fromFile.signer);

    const opened = await devices.open(restored.identity.encryption.privateKey, restored.recipient, approval.delivery);

    expect(opened).toEqual(dataKey);
  }, 30_000);

  it('accepts changed help text, a note above the recovery data, and trailing empty lines', async () => {
    const { text, approval } = fixture;
    const heading = '## Recovery data';

    for (const valid of [
      `# Nive recovery key\n\nUpdated recovery instructions.\n${text.slice(text.indexOf(heading))}`,
      text.replace(heading, `Synthetic note about the ## Recovery data section.\n${heading}`),
      `${text}\n\n`,
    ]) {
      const restored = await importFile(valid);

      expect(restored.recipient).toEqual(approval.delivery.binding);
    }
  }, 30_000);

  it.each(['', 'application/octet-stream', 'text/plain; charset=utf-8'])(
    'accepts a .txt file with MIME type "%s"',
    async (type) => {
      const restored = await importFile(fixture.text, 'synthetic.txt', type);

      expect(restored.recipient).toEqual(fixture.approval.delivery.binding);
    },
    30_000,
  );

  it('requires the Nive title, a single recovery heading and the exact ordered data lines', async () => {
    const { text } = fixture;

    for (const invalid of [
      text.replace('# Nive recovery key\n', ''),
      text.replace('# Nive recovery key', '# Visomi Vault recovery key'),
      text.replace('## Recovery data\n', ''),
      text.replace('## Recovery data', '## Recovery data\n## Recovery data'),
      text.replace('Domain: notes', 'Domain: other'),
      text.replace('Product: synthetic\nDomain: notes', 'Domain: notes\nProduct: synthetic'),
      text.replace('Recipient device:', 'Unexpected line\nRecipient device:'),
      text.replace('Signing key:', '\nSigning key:'),
      `${text} \n`,
    ]) {
      await expect(importFile(invalid)).rejects.toMatchObject({ code: 'recovery-required' });
    }
  }, 30_000);

  it('requires the correct phrase and rejects authenticated metadata and ciphertext changes', async () => {
    const { text } = fixture;

    await expect(importFile(text, 'synthetic.txt', 'text/plain', '')).rejects.toMatchObject({
      code: 'recovery-required',
    });

    await expect(importFile(text, 'synthetic.txt', 'text/plain', 'wrong synthetic phrase')).rejects.toMatchObject({
      code: 'recovery-required',
    });

    for (const tampered of [
      text.replace(/^Epoch: .+$/m, 'Epoch: 999'),
      text.replace(
        /^(Identity: )([A-Za-z0-9_-])/m,
        (_, prefix: string, first: string) => prefix + (first === 'A' ? 'B' : 'A'),
      ),
    ]) {
      expect(tampered).not.toBe(text);

      await expect(importFile(tampered)).rejects.toMatchObject({ code: 'recovery-required' });
    }
  }, 30_000);

  it('rejects a complete legacy JSON document even with the text filename and MIME type', async () => {
    const { approval, signer, text } = fixture;
    const legacy = JSON.stringify({
      format: 'visomi.vault-recovery.v1',
      origin: binding.origin,
      recipient: approval.delivery.binding,
      signer,
      material: /^Identity: (.+)$/m.exec(text)![1],
      length: Number(/^Identity bytes: (.+)$/m.exec(text)![1]),
    });

    await expect(importFile(legacy)).rejects.toMatchObject({ code: 'recovery-required' });

    await expect(importFile(text, 'synthetic.json')).rejects.toMatchObject({ code: 'recovery-required' });

    await expect(importFile(text, 'synthetic.txt', 'application/json')).rejects.toMatchObject({
      code: 'recovery-required',
    });
  });

  it('rejects incorrect scope, origin, owner, version, duplicate fields, malformed pins and oversize files', async () => {
    const { text } = fixture;

    for (const invalid of [
      text.replace('Group: -', `Group: ${crypto.randomUUID()}`),
      text.replace('Generation: 1', 'Generation: 2'),
      text.replace(binding.origin, 'https://other.example.test'),
      text.replace(binding.ownerId, crypto.randomUUID()),
      text.replace('recovery.v4', 'recovery.v2').replace(/^Checkpoint: .+\nEpoch: .+\n/m, ''),
      text.replace(/^Checkpoint: .+$/m, 'Checkpoint: AA'),
      text.replace(/^Epoch: .+$/m, 'Epoch: 0'),
      `${text}Identity: AA`,
      text.replace(/^Signing key: .+$/m, 'Signing key: AA'),
      text.replace(/^Identity bytes: .+$/m, 'Identity bytes: 8193'),
      text.replace(/^Identity: .+$/m, 'Identity: AAA'),
      text.padEnd(20001),
      new Uint8Array([0xc3, 0x28]),
    ]) {
      await expect(importFile(invalid)).rejects.toMatchObject({ code: 'recovery-required' });
    }
  }, 30_000);
});

it('rejects samples at the unbiased cutoff and reaches both ends of the EFF list', () => {
  const samples = [65535, 62208, 0, 7775, 62207, 7776, 2008, 7775];
  const getRandomValues = vi.fn((sample: Uint16Array) => {
    sample[0] = samples.shift()!;

    return sample;
  });
  const passphrase = generateRecoveryPassphrase({ getRandomValues } as unknown as Crypto);

  expect(passphrase === 'abacus zoom zoom abacus drop-down zoom').toBe(true);
  expect(getRandomValues).toHaveBeenCalledTimes(8);
});
