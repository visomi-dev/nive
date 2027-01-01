import { createCipheriv, hkdfSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

// Independent public synthetic reference: no import from the implementation under test.
const referenceKey = Buffer.alloc(32, 7);
const secret = Buffer.alloc(32, 9);
const salt = Buffer.alloc(32, 3);
const referenceNonce = Buffer.alloc(12, 5);
const scope = {
  kind: 'resource',
  tenantId: '11111111-1111-4111-8111-111111111111',
  groupId: null,
  resourceId: '22222222-2222-4222-8222-222222222222',
};
const nive = process.argv.includes('--nive');
const domain = { product: nive ? 'nive' : 'synthetic-example', domain: 'private-resources', scope, generation: 1 };
const referenceContext = {
  key: domain,
  target: scope,
  objectId: '33333333-3333-4333-8333-333333333333',
  schemaVersion: 1,
  revision: 1,
  kind: 'record',
  previousCheckpoint: null,
};
const wrapping = {
  key: domain,
  ownerId: '44444444-4444-4444-8444-444444444444',
  deviceId: '55555555-5555-4555-8555-555555555555',
  method: 'passkey-prf',
  methodId: 'AQ',
  origin: 'https://synthetic.example.test',
  use: 'personal',
};
const scopeTuple = (value) => [value.kind, value.tenantId, value.groupId ?? null, value.resourceId ?? null];

function dataAad(context) {
  return JSON.stringify([
    'visomi.data',
    2,
    'A256GCM',
    context.key.product,
    context.key.domain,
    scopeTuple(context.key.scope),
    scopeTuple(context.target),
    context.key.generation,
    context.objectId,
    context.schemaVersion,
    context.revision,
    context.kind,
    context.previousCheckpoint,
  ]);
}

const referenceAad = dataAad(referenceContext);
const referencePlaintext = Buffer.from('Synthetic public vector ☃', 'utf8');

function encrypt(keyBytes, aadText, value, iv) {
  const cipher = createCipheriv('aes-256-gcm', keyBytes, iv);

  cipher.setAAD(Buffer.from(aadText, 'utf8'));

  return Buffer.concat([cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

function padData(value) {
  const padded = Buffer.alloc(Math.max(4096, 2 ** Math.ceil(Math.log2(value.length + 4))));

  padded.writeUInt32BE(value.length);
  value.copy(padded, 4);

  return padded;
}

function wrappingVector(context, wrappingSalt, nonce) {
  const { key } = context;
  const aad = JSON.stringify([
    'visomi.wrap',
    1,
    'A256GCM',
    'HKDF-SHA-256',
    key.product,
    key.domain,
    scopeTuple(key.scope),
    key.generation,
    context.ownerId,
    context.deviceId,
    context.method,
    context.methodId,
    context.origin,
    context.use,
  ]);
  const derived = Buffer.from(hkdfSync('sha256', secret, wrappingSalt, Buffer.from(aad), 32));

  return {
    wrappingAad: aad,
    derivedWrappingKeyHex: derived.toString('hex'),
    wrapped: {
      format: 'visomi.wrap',
      version: 1,
      algorithm: 'A256GCM',
      kdf: 'HKDF-SHA-256',
      context,
      salt: wrappingSalt.toString('base64url'),
      nonce: nonce.toString('base64url'),
      ciphertext: encrypt(derived, aad, referenceKey, nonce),
    },
  };
}

const personal = wrappingVector(wrapping, salt, referenceNonce);
const householdContext = { ...wrapping, use: 'household' };
const household = wrappingVector(householdContext, Buffer.alloc(32, 4), Buffer.alloc(12, 6));
const custody = wrappingVector(
  {
    ...householdContext,
    key: { ...domain, domain: 'device-custody', scope: { ...scope, resourceId: wrapping.deviceId } },
  },
  Buffer.alloc(32, 5),
  Buffer.alloc(12, 7),
);
const { use: _householdUse, ...missingUse } = householdContext;

const fixture = {
  status: 'synthetic-reference-not-security-approval',
  reference: 'Node crypto createCipheriv and hkdfSync; native clients not yet executed',
  dataKeyHex: referenceKey.toString('hex'),
  secretHex: secret.toString('hex'),
  plaintextHex: referencePlaintext.toString('hex'),
  dataAad: referenceAad,
  wrappingAad: personal.wrappingAad,
  derivedWrappingKeyHex: personal.derivedWrappingKeyHex,
  data: {
    format: 'visomi.data',
    version: 2,
    algorithm: 'A256GCM',
    context: referenceContext,
    nonce: referenceNonce.toString('base64url'),
    ciphertext: encrypt(referenceKey, referenceAad, padData(referencePlaintext), referenceNonce),
  },
  wrapped: personal.wrapped,
  household,
  custody,
  missingUse: { ...household.wrapped, context: missingUse },
  wrongUse: { ...household.wrapped, context: { ...householdContext, use: 'personal' } },
};

const tenant = { kind: 'tenant', tenantId: scope.tenantId };
const group = { ...tenant, kind: 'group', groupId: '77777777-7777-4777-8777-777777777777' };
const resource = { ...group, kind: 'resource', resourceId: scope.resourceId };
const sibling = { ...resource, resourceId: '88888888-8888-4888-8888-888888888888' };
const keyByte = { tenant: 21, group: 22, resource: 23 };

const matrix = [
  ['tenant-to-tenant', tenant, tenant, 'record'],
  ['tenant-to-group', tenant, group, 'event'],
  ['tenant-to-resource', tenant, resource, 'snapshot'],
  ['group-to-group', group, group, 'record'],
  ['group-to-resource', group, resource, 'event'],
  ['group-to-sibling', group, sibling, 'event'],
  ['resource-to-resource', resource, resource, 'tombstone'],
].map(([id, keyScope, target, kind], index) => {
  const context = {
    key: { ...domain, scope: keyScope },
    target,
    objectId: '99999999-9999-4999-8999-999999999999',
    schemaVersion: 1,
    revision: 1,
    kind,
    previousCheckpoint: kind === 'event' ? Buffer.alloc(32, 42).toString('base64url') : null,
  };
  const aad = dataAad(context);
  const key = Buffer.alloc(32, keyByte[keyScope.kind]);
  const plaintext = kind === 'tombstone' ? Buffer.alloc(0) : Buffer.from(`Synthetic ${id} ☃`, 'utf8');
  const nonce = Buffer.alloc(12, index + 16);
  const serialized = JSON.stringify({
    format: 'visomi.data',
    version: 2,
    algorithm: 'A256GCM',
    context,
    nonce: nonce.toString('base64url'),
    ciphertext: encrypt(key, aad, padData(plaintext), nonce),
  });

  return { id, dataKeyHex: key.toString('hex'), plaintextHex: plaintext.toString('hex'), aad, serialized };
});

const fixtures = nive
  ? [['crypto-nive-v1.json', fixture]]
  : [
      ['crypto-v1.json', fixture],
      ['data-matrix-v2.json', matrix],
    ];

for (const [name, value] of fixtures) {
  const path = new URL(`../../../../shared/db/fixtures/${name}`, import.meta.url);
  const serialized = `${JSON.stringify(value, null, 2)}\n`;

  if (process.argv.includes('--check')) {
    const current = await readFile(path, 'utf8');

    if (current !== serialized) {
      throw new Error(`${name} differs from the independent Node reference`);
    }
  } else {
    await writeFile(path, serialized);
  }
}
