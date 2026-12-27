import {
  generateKeyPairSync,
  sign,
  verify,
  publicEncrypt,
  privateDecrypt,
  createHash,
  createPrivateKey,
  createPublicKey,
} from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const path = new URL('../../../../shared/db/fixtures/devices-v1.json', import.meta.url);
const reference = JSON.parse(readFileSync(new URL('../../../../shared/db/fixtures/crypto-v1.json', import.meta.url)));
const rawKey = Buffer.from(reference.dataKeyHex, 'hex');

if (process.argv.includes('--generate')) {
  // Deliberately public test-only private keys. Never import these outside synthetic interoperability tests.
  const signing = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const encryption = generateKeyPairSync('rsa', { modulusLength: 3072, publicExponent: 65537 });
  const challenge = {
    format: 'visomi.device-enrollment',
    version: 1,
    key: reference.data.context.key,
    ownerId: reference.wrapped.context.ownerId,
    deviceId: reference.wrapped.context.deviceId,
    requestId: '66666666-6666-4666-8666-666666666666',
    challenge: Buffer.alloc(32, 11).toString('base64url'),
    expiresAt: '2030-01-01T00:00:00.000Z',
    keys: {
      signing: signing.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
      encryption: encryption.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    },
  };
  const scope = challenge.key.scope;
  const keyFields = [
    challenge.key.product,
    challenge.key.domain,
    [scope.kind, scope.tenantId, scope.groupId, scope.resourceId],
    challenge.key.generation,
  ];
  const message = JSON.stringify([
    'visomi.device-enrollment',
    1,
    ...keyFields,
    challenge.ownerId,
    challenge.deviceId,
    challenge.requestId,
    challenge.challenge,
    challenge.expiresAt,
    challenge.keys.signing,
    challenge.keys.encryption,
  ]);
  const proof = sign('sha256', Buffer.from(message), { key: signing.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
    'base64url',
  );
  const binding = {
    key: challenge.key,
    ownerId: challenge.ownerId,
    deviceId: challenge.deviceId,
    requestId: challenge.requestId,
    challenge: challenge.challenge,
    fingerprint: createHash('sha256').update(message).digest('base64url'),
    encryption: challenge.keys.encryption,
  };
  const label = JSON.stringify([
    'visomi.device-key',
    1,
    'RSA-OAEP-3072-SHA-256',
    ...keyFields,
    binding.ownerId,
    binding.deviceId,
    binding.requestId,
    binding.challenge,
    binding.fingerprint,
    binding.encryption,
  ]);
  const ciphertext = publicEncrypt(
    { key: encryption.publicKey, oaepHash: 'sha256', oaepLabel: Buffer.from(label) },
    rawKey,
  ).toString('base64url');

  writeFileSync(
    path,
    `${JSON.stringify(
      {
        status: 'PUBLIC-SYNTHETIC-PRIVATE-KEYS-NEVER-USE-IN-PRODUCTION',
        message,
        label,
        challenge,
        proof,
        delivery: { format: 'visomi.device-key', version: 1, algorithm: 'RSA-OAEP-3072-SHA-256', binding, ciphertext },
        signingPrivatePkcs8: signing.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
        encryptionPrivatePkcs8: encryption.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
      },
      null,
      2,
    )}\n`,
  );
}

const fixture = JSON.parse(readFileSync(path));

const signingKey = {
  key: Buffer.from(fixture.challenge.keys.signing, 'base64url'),
  format: 'der',
  type: 'spki',
  dsaEncoding: 'ieee-p1363',
};

if (!verify('sha256', Buffer.from(fixture.message), signingKey, Buffer.from(fixture.proof, 'base64url'))) {
  throw new Error('Synthetic signature fixture invalid');
}

const encryptionKey = {
  key: Buffer.from(fixture.encryptionPrivatePkcs8, 'base64url'),
  format: 'der',
  type: 'pkcs8',
  oaepHash: 'sha256',
  oaepLabel: Buffer.from(fixture.label),
};

if (!privateDecrypt(encryptionKey, Buffer.from(fixture.delivery.ciphertext, 'base64url')).equals(rawKey)) {
  throw new Error('Synthetic delivery fixture invalid');
}

// Independent Node framing for current and historical deliveries; no production contract implementation is imported.
const historyPath = new URL('../../../../shared/db/fixtures/devices-history-v1.json', import.meta.url);
const keyFields = (key) => [
  key.product,
  key.domain,
  [key.scope.kind, key.scope.tenantId, key.scope.groupId, key.scope.resourceId],
  key.generation,
];
const enrollmentMessage = (challenge) =>
  JSON.stringify([
    'visomi.device-enrollment',
    1,
    ...keyFields(challenge.key),
    challenge.ownerId,
    challenge.deviceId,
    challenge.requestId,
    challenge.challenge,
    challenge.expiresAt,
    challenge.keys.signing,
    challenge.keys.encryption,
  ]);
const deliveryLabel = (binding) =>
  JSON.stringify([
    'visomi.device-key',
    1,
    'RSA-OAEP-3072-SHA-256',
    ...keyFields(binding.key),
    binding.ownerId,
    binding.deviceId,
    binding.requestId,
    binding.challenge,
    binding.fingerprint,
    binding.encryption,
  ]);

if (process.argv.includes('--history') || process.argv.includes('--generate')) {
  const challenge = {
    ...fixture.challenge,
    key: { ...fixture.challenge.key, generation: 2 },
    requestId: '88888888-8888-4888-8888-888888888888',
  };
  const message = enrollmentMessage(challenge);
  const privateKey = createPrivateKey({
    key: Buffer.from(fixture.signingPrivatePkcs8, 'base64url'),
    format: 'der',
    type: 'pkcs8',
  });
  const proof = {
    ...challenge,
    proof: sign('sha256', Buffer.from(message), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  };
  const binding = {
    key: challenge.key,
    ownerId: challenge.ownerId,
    deviceId: challenge.deviceId,
    requestId: challenge.requestId,
    challenge: challenge.challenge,
    fingerprint: createHash('sha256').update(message).digest('base64url'),
    encryption: challenge.keys.encryption,
  };
  const seal = (generation, raw) => {
    const recipient = { ...binding, key: { ...binding.key, generation } };
    const publicKey = createPublicKey({
      key: Buffer.from(recipient.encryption, 'base64url'),
      format: 'der',
      type: 'spki',
    });
    const ciphertext = publicEncrypt(
      { key: publicKey, oaepHash: 'sha256', oaepLabel: Buffer.from(deliveryLabel(recipient)) },
      raw,
    ).toString('base64url');

    return {
      format: 'visomi.device-key',
      version: 1,
      algorithm: 'RSA-OAEP-3072-SHA-256',
      binding: recipient,
      ciphertext,
    };
  };
  const currentRaw = Buffer.alloc(32, 23);
  const delivery = seal(2, currentRaw);
  const history = [seal(1, rawKey)];

  writeFileSync(
    historyPath,
    `${JSON.stringify(
      {
        status: fixture.status,
        keysFixture: 'devices-v1.json',
        message,
        currentLabel: deliveryLabel(delivery.binding),
        historicalLabel: deliveryLabel(history[0].binding),
        currentDataKeyHex: currentRaw.toString('hex'),
        historicalDataKeyHex: rawKey.toString('hex'),
        proof,
        delivery,
        history,
      },
      null,
      2,
    )}\n`,
  );
}

const historical = JSON.parse(readFileSync(historyPath));
const { proof } = historical;

if (
  historical.message !== enrollmentMessage(proof) ||
  !verify('sha256', Buffer.from(historical.message), signingKey, Buffer.from(proof.proof, 'base64url'))
) {
  throw new Error('Synthetic historical recipient proof invalid');
}

for (const [delivery, label, hex] of [
  [historical.delivery, historical.currentLabel, historical.currentDataKeyHex],
  [historical.history[0], historical.historicalLabel, historical.historicalDataKeyHex],
]) {
  if (
    label !== deliveryLabel(delivery.binding) ||
    !privateDecrypt(
      { ...encryptionKey, oaepLabel: Buffer.from(label) },
      Buffer.from(delivery.ciphertext, 'base64url'),
    ).equals(Buffer.from(hex, 'hex'))
  ) {
    throw new Error('Synthetic historical delivery fixture invalid');
  }
}

// Sync request signatures are checked independently of the production contract.
const syncPath = new URL('../../../../shared/db/fixtures/sync-v2.json', import.meta.url);
const sync = JSON.parse(readFileSync(syncPath));
const pulls = Object.values(sync.requests).map(({ authorization, head, limit, protocols, protocol }) => [
  authorization,
  ['pull', protocols ?? protocol, head.cursor, head.checkpoint, limit ?? 25, sync.csrf],
]);
const pushes = Object.values(sync.pushes).map(({ request }) => {
  const { authorization, protocol, operationId, head, writes } = request;

  return [
    authorization,
    [
      'visomi.sync-batch',
      protocol,
      operationId,
      head.cursor,
      head.checkpoint,
      writes.map(({ expectedRevision, envelope }) => [expectedRevision, JSON.stringify(envelope)]),
    ],
  ];
});
const actionMessage = ({ key, target, deviceId, operationId, epoch, action, bodyHash }) =>
  JSON.stringify([
    'visomi.device-action',
    2,
    ...keyFields(key),
    [target.kind, target.tenantId, target.groupId ?? null, target.resourceId ?? null],
    deviceId,
    operationId,
    epoch,
    action,
    bodyHash,
  ]);

if (process.argv.includes('--sign-sync') || process.argv.includes('--generate')) {
  const key = createPrivateKey({
    key: Buffer.from(fixture.signingPrivatePkcs8, 'base64url'),
    format: 'der',
    type: 'pkcs8',
  });

  sync.signing = fixture.challenge.keys.signing;

  for (const [authorization, body] of [...pulls, ...pushes]) {
    authorization.bodyHash = createHash('sha256').update(JSON.stringify(body)).digest('base64url');
    authorization.signature = sign('sha256', Buffer.from(actionMessage(authorization)), {
      key,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
  }

  writeFileSync(syncPath, `${JSON.stringify(sync, null, 2)}\n`);
}

for (const [authorization, body] of [...pulls, ...pushes]) {
  const bodyHash = createHash('sha256').update(JSON.stringify(body)).digest('base64url');

  if (
    sync.signing !== fixture.challenge.keys.signing ||
    authorization.bodyHash !== bodyHash ||
    !verify(
      'sha256',
      Buffer.from(actionMessage(authorization)),
      signingKey,
      Buffer.from(authorization.signature, 'base64url'),
    )
  ) {
    throw new Error('Synthetic sync action fixture invalid');
  }
}
