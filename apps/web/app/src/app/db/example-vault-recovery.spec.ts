import {
  deviceChallengeSchema,
  verifyMembershipRecord,
  type DeviceChallenge,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { encodeBytes, membershipCrypto, WebCryptoDevices, type DeviceCustody } from '@visomi-stack/web-frontend-db';

import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { prepareCheckpointRecovery, readRecovery } from './example-vault-recovery';

const binding: WrappingContext = {
  origin: 'https://vault.example.test',
  ownerId: crypto.randomUUID(),
  deviceId: crypto.randomUUID(),
  method: 'passkey-prf',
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
  const { file, record } = await prepareCheckpointRecovery(api, '/synthetic', {} as VaultSession, {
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
  const text = await file.text();

  return { file, approval, signer, devices, dataKey, text, pin: verified.pin };
}

function importFile(content: BlobPart, name = 'synthetic.txt', type = 'text/plain') {
  return readRecovery(new File([content], name, { type }), binding.key, binding.ownerId, binding.origin);
}

describe('user-held recovery text', () => {
  let fixture: Awaited<ReturnType<typeof setup>>;

  beforeAll(async () => {
    const prepared = await setup();

    fixture = prepared;
  });

  it('opens the signed delivery using the pins and nonextractable identity restored from UTF-8 text', async () => {
    const { approval, devices, file, signer, text, dataKey } = fixture;

    expect(file.type).toBe('text/plain');
    expect(text.startsWith('# Nive recovery key\n')).toBe(true);
    expect(text.includes('{')).toBe(false);

    const restored = await importFile(`\uFEFF${text.replaceAll('\n', '\r\n')}`);

    expect(restored.recipient).toEqual(approval.delivery.binding);
    expect(restored.signer).toEqual(signer);
    expect(restored.identity.encryption.privateKey.extractable).toBe(false);
    expect(restored.pin).toEqual(fixture.pin);

    const opened = await devices.open(restored.identity.encryption.privateKey, restored.recipient, approval.delivery);

    expect(opened).toEqual(dataKey);
  });

  it('restores the generation and checkpoint from a v3 recovery file after rotation', async () => {
    const checkpoint = encodeBytes(crypto.getRandomValues(new Uint8Array(32)));
    const text = fixture.text
      .replace('Generation: 1', 'Generation: 2')
      .replace(/^Checkpoint: .+$/m, `Checkpoint: ${checkpoint}`)
      .replace(/^Epoch: .+$/m, 'Epoch: 5');
    const file = new File([text], 'synthetic-v3.txt', { type: 'text/plain' });
    const { ownerId, origin, key } = binding;
    const restored = await readRecovery(file, { ...key, generation: 2 }, ownerId, origin);

    expect(restored.pin).toEqual({ checkpoint, epoch: 5 });
    expect(restored.recipient.key).toEqual({ ...key, generation: 2 });

    await expect(readRecovery(file, key, ownerId, origin)).rejects.toMatchObject({ code: 'recovery-required' });
  });

  it('restores pasted recovery text with the same identity and pins as a file', async () => {
    const { approval, dataKey, devices, text } = fixture;
    const restored = await readRecovery(text, binding.key, binding.ownerId, binding.origin);
    const fromFile = await importFile(text);

    expect(restored.pin).toEqual(fromFile.pin);
    expect(restored.recipient).toEqual(fromFile.recipient);
    expect(restored.signer).toEqual(fromFile.signer);

    const opened = await devices.open(restored.identity.encryption.privateKey, restored.recipient, approval.delivery);

    expect(opened).toEqual(dataKey);
  });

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
  });

  it.each(['', 'application/octet-stream', 'text/plain; charset=utf-8'])(
    'accepts a .txt file with MIME type "%s"',
    async (type) => {
      const restored = await importFile(fixture.text, 'synthetic.txt', type);

      expect(restored.recipient).toEqual(fixture.approval.delivery.binding);
    },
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
  });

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
      text.replace('recovery.v3', 'recovery.v2').replace(/^Checkpoint: .+\nEpoch: .+\n/m, ''),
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
  });
});
