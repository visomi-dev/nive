import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const fixture = (name) => new URL(`../../../../shared/db/fixtures/${name}-v1.json`, import.meta.url);
const read = (name) => JSON.parse(readFileSync(fixture(name), 'utf8'));
const devices = read('devices');
const sync = JSON.parse(readFileSync(new URL('../../../../shared/db/fixtures/sync-v2.json', import.meta.url), 'utf8'));
const { key, ownerId, deviceId, keys } = devices.challenge;
const tuple = ({ kind, tenantId, groupId = null, resourceId = null }) => [kind, tenantId, groupId, resourceId];
const hash = (message) => createHash('sha256').update(message).digest('base64url');
const signing = createPublicKey({ key: Buffer.from(keys.signing, 'base64url'), format: 'der', type: 'spki' });
const signature = (message, privateKey) =>
  sign('sha256', Buffer.from(message), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');

const payload = {
  ownerId,
  key,
  epoch: 1,
  signer: deviceId,
  previous: null,
  change: { kind: 'bootstrap', proof: { ...devices.challenge, proof: devices.proof }, memberKind: 'device' },
};
const transition = JSON.stringify([
  'visomi.vault-membership-transition',
  2,
  ownerId,
  key.product,
  key.domain,
  tuple(key.scope),
  1,
  1,
  deviceId,
  null,
  payload.change,
]);
const next = hash(
  JSON.stringify([
    'visomi.vault-membership',
    2,
    ownerId,
    key.product,
    key.domain,
    tuple(key.scope),
    1,
    1,
    [[deviceId, keys.signing, keys.encryption, 'device']],
    null,
    hash(transition),
  ]),
);
const canonical = ({ head, membershipCheckpoint, stateDigest }) =>
  JSON.stringify(['visomi.sync-state', 1, head.cursor, head.checkpoint, membershipCheckpoint, stateDigest]);
const actionMessage = (authorization) =>
  JSON.stringify([
    'visomi.device-action',
    2,
    key.product,
    key.domain,
    tuple(key.scope),
    1,
    tuple(authorization.target),
    authorization.deviceId,
    authorization.operationId,
    1,
    'sync',
    authorization.bodyHash,
  ]);
const state = (units) =>
  JSON.stringify(
    units.map(({ objectId, revision, generation, envelope }) => [
      objectId,
      revision,
      generation,
      envelope && JSON.stringify(envelope),
    ]),
  );

if (process.argv.includes('--generate')) {
  const privateKey = createPrivateKey({
    key: Buffer.from(devices.signingPrivatePkcs8, 'base64url'),
    format: 'der',
    type: 'pkcs8',
  });
  const genesis = { version: 2, payload, signature: signature(transition, privateKey), next };
  const at = ({ cursor, checkpoint }, units, action = {}) => {
    const head = { cursor, checkpoint };
    const proof = { head, membershipCheckpoint: next, stateDigest: hash(state(units)) };
    const authorization = {
      key,
      target: key.scope,
      deviceId,
      operationId: '0192c537-c600-7000-8000-000000000001',
      epoch: 1,
      action: 'sync',
      bodyHash: hash(canonical(proof)),
      ...action,
    };

    return {
      protocol: 2,
      floor: head,
      proof: {
        ...proof,
        authorization: { ...authorization, signature: signature(actionMessage(authorization), privateKey) },
      },
      units,
    };
  };

  const { envelope } = sync.events.first;
  const liveUnit = { objectId: envelope.context.objectId, revision: 1, generation: 1, envelope };
  const deletedUnit = { ...liveUnit, revision: 2, envelope: null };
  const live = at(sync.pins.first, [liveUnit]);
  const deleted = at(sync.pins.deleted, [deletedUnit]);
  const wrongId = '99999999-9999-4999-8999-999999999999';
  const tampered = structuredClone(live);
  const ciphertext = Buffer.from(tampered.units[0].envelope.ciphertext, 'base64url');

  ciphertext[0] ^= 1;
  tampered.units[0].envelope.ciphertext = ciphertext.toString('base64url');

  const vectors = {
    status: 'PUBLIC-SYNTHETIC-VECTORS-NEVER-USE-IN-PRODUCTION',
    dataKeyHex: sync.dataKeys[1],
    membership: { ownerId, records: [genesis] },
    membershipPin: { epoch: 1, checkpoint: next },
    target: key.scope,
    key,
    live,
    deleted,
    messages: {
      state: state(live.units),
      body: canonical(live.proof),
      action: actionMessage(live.proof.authorization),
    },
    negative: [
      { id: 'stale', pin: sync.pins.deleted, response: live, expected: 'context-mismatch' },
      { id: 'incomplete', response: at(sync.pins.deleted, []), expected: 'context-mismatch' },
      {
        id: 'wrong-scope',
        response: at(sync.pins.deleted, [deletedUnit], {
          target: { ...key.scope, resourceId: wrongId },
        }),
        expected: 'context-mismatch',
      },
      {
        id: 'wrong-signer',
        response: at(sync.pins.deleted, [deletedUnit], { deviceId: wrongId }),
        expected: 'context-mismatch',
      },
      { id: 'tampered', response: tampered, expected: 'integrity-failure' },
    ],
  };

  writeFileSync(fixture('checkpoint'), `${JSON.stringify(vectors, null, 2)}\n`);
}

const vectors = read('checkpoint');
const checkSignature = (message, encoded) =>
  verify(
    'sha256',
    Buffer.from(message),
    { key: signing, dsaEncoding: 'ieee-p1363' },
    Buffer.from(encoded, 'base64url'),
  );
const signed = [vectors.live, vectors.deleted, ...vectors.negative.map(({ response }) => response)];

if (
  !checkSignature(transition, vectors.membership.records[0].signature) ||
  vectors.membership.records[0].next !== next ||
  signed.some(
    ({ proof }) =>
      proof.authorization.bodyHash !== hash(canonical(proof)) ||
      !checkSignature(actionMessage(proof.authorization), proof.authorization.signature),
  ) ||
  hash(state(vectors.live.units)) !== vectors.live.proof.stateDigest ||
  hash(state(vectors.deleted.units)) !== vectors.deleted.proof.stateDigest ||
  vectors.messages.state !== state(vectors.live.units) ||
  vectors.messages.body !== canonical(vectors.live.proof) ||
  vectors.messages.action !== actionMessage(vectors.live.proof.authorization)
) {
  throw new Error('Synthetic checkpoint vector mismatch');
}
