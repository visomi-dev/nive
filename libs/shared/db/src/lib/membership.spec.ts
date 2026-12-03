import { beforeAll, describe, expect, it, vi } from 'vitest';

import { deviceProofMessage, type DeviceChallenge, type DeviceDelivery } from './device-contract';
import {
  membershipMessage,
  membershipCheckpoint,
  membershipRecipient,
  nextMembership,
  requireMembershipRoster,
  verifyMembershipLog,
  type MembershipHead,
  type MembershipCrypto,
  type MembershipPayload,
  type MembershipRecord,
} from './membership';

const ownerId = id(100);
const key = {
  product: 'example',
  domain: 'private-resources',
  scope: { kind: 'tenant' as const, tenantId: id(200) },
  generation: 1,
};
const subtle = globalThis.crypto.subtle;
const signingPair = () => subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
const crypto: MembershipCrypto = {
  digest: async (message) => {
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(message));

    return Buffer.from(digest).toString('base64url');
  },
  verify: async (spki, signature, message) => {
    const verificationKey = await subtle.importKey(
      'spki',
      Buffer.from(spki, 'base64url'),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );

    return subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verificationKey,
      Buffer.from(signature, 'base64url'),
      new TextEncoder().encode(message),
    );
  },
};
const bytes = (length: number) => Buffer.alloc(length).toString('base64url');

function id(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
}

async function sign(privateKey: Awaited<ReturnType<typeof signingPair>>['privateKey'], value: string): Promise<string> {
  const signature = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(value));

  return Buffer.from(signature).toString('base64url');
}

async function member(number: number) {
  const pair = await signingPair();
  const signing = await subtle.exportKey('spki', pair.publicKey);
  const challenge: DeviceChallenge = {
    format: 'visomi.device-enrollment',
    version: 1,
    key,
    ownerId,
    deviceId: id(number),
    requestId: id(number + 10),
    challenge: bytes(32),
    expiresAt: '2026-11-28T12:00:00.000Z',
    keys: {
      signing: Buffer.from(signing).toString('base64url'),
      encryption: bytes(422),
    },
  };
  const proof = await sign(pair.privateKey, deviceProofMessage(challenge));

  return { challenge, proof: { ...challenge, proof }, pair };
}

async function delivery(recipient: DeviceChallenge, generation: number, byte = 0): Promise<DeviceDelivery> {
  const result = await membershipRecipient(crypto, recipient, { ...key, generation });

  return {
    format: 'visomi.device-key',
    version: 1,
    algorithm: 'RSA-OAEP-3072-SHA-256',
    binding: result,
    ciphertext: Buffer.alloc(384, byte).toString('base64url'),
  };
}

async function record(
  signer: Awaited<ReturnType<typeof member>>,
  change: MembershipPayload['change'],
  prior?: MembershipHead,
) {
  const payload: MembershipPayload = {
    ownerId,
    key: { ...key, generation: (prior?.key.generation ?? 1) + Number(change.kind === 'rotate') },
    epoch: (prior?.pin.epoch ?? 0) + 1,
    previous: prior?.pin.checkpoint ?? null,
    signer: signer.challenge.deviceId,
    change,
  };
  const head = await nextMembership(crypto, payload, prior);
  const signature2 = await sign(signer.pair.privateKey, membershipMessage(payload));

  const signed: MembershipRecord = {
    version: 2,
    payload,
    next: head.pin.checkpoint,
    signature: signature2,
  };

  return { head, signed };
}

describe('v2 membership', () => {
  let a: Awaited<ReturnType<typeof member>>;
  let b: Awaited<ReturnType<typeof member>>;
  let c: Awaited<ReturnType<typeof member>>;
  let bootstrap: Awaited<ReturnType<typeof record>>;
  let approveB: Awaited<ReturnType<typeof record>>;
  let approveC: Awaited<ReturnType<typeof record>>;
  let revoke: Awaited<ReturnType<typeof record>>;
  let rotate: Awaited<ReturnType<typeof record>>;
  let log: MembershipRecord[];

  beforeAll(async () => {
    const result2 = await Promise.all([member(1), member(2), member(3)]);

    [a, b, c] = result2;
    const result3 = await record(a, { kind: 'bootstrap', memberKind: 'device', proof: a.proof });

    bootstrap = result3;
    const bDelivery = await delivery(b.challenge, 1);

    const result4 = await record(
      a,
      {
        kind: 'approve',
        memberKind: 'recovery',
        proof: b.proof,
        delivery: bDelivery,
      },
      bootstrap.head,
    );

    approveB = result4;
    const cDelivery = await delivery(c.challenge, 1);

    const result5 = await record(
      a,
      {
        kind: 'approve',
        memberKind: 'device',
        proof: c.proof,
        delivery: cDelivery,
      },
      approveB.head,
    );

    approveC = result5;
    const result6 = await record(a, { kind: 'revoke', deviceIds: [b.challenge.deviceId] }, approveC.head);

    revoke = result6;
    const aDelivery = await delivery(a.challenge, 2);

    const cDelivery2 = await delivery(c.challenge, 2);

    const result7 = await record(
      a,
      {
        kind: 'rotate',
        deliveries: [aDelivery, cDelivery2],
      },
      revoke.head,
    );

    rotate = result7;
    log = [bootstrap, approveB, approveC, revoke, rotate].map(({ signed }) => signed);
  });

  function verify(records = log, pin = bootstrap.head.pin, current = rotate.head.key) {
    return verifyMembershipLog(crypto, { ownerId, records }, pin, ownerId, current);
  }

  it('advances a pinned client through a signed removal and rotation', async () => {
    const head = await verify();

    expect(head.pin).toEqual(rotate.head.pin);
    expect([...head.members.keys()]).toEqual([a.challenge.deviceId, c.challenge.deviceId]);
    expect(head.previouslyEnrolled.has(b.challenge.deviceId)).toBe(true);
  });

  it('verifies each transition and enrollment proof exactly once per replay', async () => {
    const verifySignature = vi.fn(crypto.verify);
    const runtime = { ...crypto, verify: verifySignature };

    await expect(
      verifyMembershipLog(runtime, { ownerId, records: log }, approveC.head.pin, ownerId, rotate.head.key),
    ).resolves.toEqual(rotate.head);

    expect(verifySignature.mock.calls.map((call) => call[2])).toEqual([
      deviceProofMessage(a.challenge),
      membershipMessage(bootstrap.signed.payload),
      deviceProofMessage(b.challenge),
      membershipMessage(approveB.signed.payload),
      deviceProofMessage(c.challenge),
      membershipMessage(approveC.signed.payload),
      membershipMessage(revoke.signed.payload),
      membershipMessage(rotate.signed.payload),
    ]);
  });

  it('rejects tampered signatures, wrong signers and a revoked signer', async () => {
    const wrong = await sign(c.pair.privateKey, membershipMessage(rotate.signed.payload));
    const revoked = { ...rotate.signed.payload, signer: b.challenge.deviceId };
    const revokedSignature = await sign(b.pair.privateKey, membershipMessage(revoked));

    for (const replacement of [
      { ...rotate.signed, signature: bytes(64) },
      { ...rotate.signed, signature: wrong },
      { ...rotate.signed, payload: revoked, signature: revokedSignature },
    ]) {
      await expect(verify([...log.slice(0, -1), replacement])).rejects.toThrow();
    }
  });

  it('rejects reordered or omitted records, rollback below the pin and a missing pin', async () => {
    await expect(verify([log[0], log[2], log[1], ...log.slice(3)])).rejects.toThrow();

    await expect(verify([log[0], ...log.slice(2)])).rejects.toThrow();

    await expect(verify(log.slice(0, -1), rotate.head.pin, revoke.head.key)).rejects.toThrow();

    await expect(verify(log, { ...bootstrap.head.pin, checkpoint: bytes(32) })).rejects.toThrow();
  });

  it('rejects a roster with unsigned removals or substitutions', async () => {
    const head = await verify(log.slice(0, 3), bootstrap.head.pin, key);
    const roster = [a, b, c].map(({ challenge }) => ({
      id: challenge.deviceId,
      ownerId,
      ...challenge.keys,
    }));

    expect(() => requireMembershipRoster(head, roster)).not.toThrow();
    expect(() => requireMembershipRoster(head, roster.slice(0, 2))).toThrow();
    expect(() =>
      requireMembershipRoster(head, [...roster.slice(0, 2), { ...roster[2], signing: roster[0].signing }]),
    ).toThrow();
  });

  it('rejects a forged member kind and substituted earlier log or removal', async () => {
    const change = approveB.signed.payload.change;

    if (change.kind !== 'approve') {
      throw new Error('Invalid fixture');
    }

    const forged = {
      ...approveB.signed,
      payload: { ...approveB.signed.payload, change: { ...change, memberKind: 'device' as const } },
    };
    const impostor = await record(c, { kind: 'bootstrap', memberKind: 'device', proof: c.proof });
    const otherRemoval = await record(a, { kind: 'revoke', deviceIds: [c.challenge.deviceId] }, approveC.head);

    await expect(verify([log[0], forged, ...log.slice(2)])).rejects.toThrow();

    await expect(verify([impostor.signed, ...log.slice(1)], approveB.head.pin)).rejects.toThrow();

    await expect(verify([...log.slice(0, 3), otherRemoval.signed, log[4]])).rejects.toThrow();
  });

  it('distinguishes concurrent rotations and rejects a fork after the pin advances', async () => {
    const aDelivery2 = await delivery(a.challenge, 2, 1);

    const cDelivery3 = await delivery(c.challenge, 2, 1);

    const other = await record(
      c,
      {
        kind: 'rotate',
        deliveries: [aDelivery2, cDelivery3],
      },
      revoke.head,
    );
    const fork = [...log.slice(0, -1), other.signed];
    const sameSigner = await record(a, { kind: 'rotate', deliveries: [aDelivery2, cDelivery3] }, revoke.head);

    expect(other.signed.next).not.toBe(rotate.signed.next);
    expect(sameSigner.signed.next).not.toBe(rotate.signed.next);

    await expect(verify(fork, rotate.head.pin)).rejects.toThrow();

    await expect(verify(fork, revoke.head.pin)).resolves.toEqual(other.head);

    await expect(verify(log.slice(0, -1), revoke.head.pin, key)).resolves.toEqual(revoke.head);

    await expect(verify(fork, other.head.pin)).resolves.toEqual(other.head);

    await expect(verify(log, other.head.pin)).rejects.toThrow();
  });

  it('uses the same checkpoint for the same members in any insertion order', async () => {
    const reverse = new Map([...rotate.head.members].reverse());
    const checkpoint = await membershipCheckpoint(crypto, rotate.signed.payload, reverse);

    expect(checkpoint).toBe(rotate.signed.next);
  });

  it('can only detect a withheld revocation after the local pin observes it', async () => {
    const conflictingRevoke = await record(c, { kind: 'revoke', deviceIds: [a.challenge.deviceId] }, approveC.head);
    const bDelivery2 = await delivery(b.challenge, 2, 2);

    const cDelivery4 = await delivery(c.challenge, 2, 2);

    const conflictingRotate = await record(
      c,
      {
        kind: 'rotate',
        deliveries: [bDelivery2, cDelivery4],
      },
      conflictingRevoke.head,
    );
    const withheld = log.slice(0, 3);
    const fork = [...withheld, conflictingRevoke.signed, conflictingRotate.signed];

    await expect(verify(withheld, approveC.head.pin, key)).resolves.toEqual(approveC.head);

    await expect(verify(fork, approveC.head.pin)).resolves.toEqual(conflictingRotate.head);

    await expect(verify(fork, revoke.head.pin)).rejects.toThrow();

    await expect(verify(withheld, revoke.head.pin, key)).rejects.toThrow();
  });
});

it('anchors a frozen generation-two upgrade to the confirmed roster and verifies its signed rotation', async () => {
  const [owner, peer] = await Promise.all([member(1), member(2)]);
  const current = { ...key, generation: 2 };
  const payload: MembershipPayload = {
    ownerId,
    key: current,
    epoch: 9,
    previous: null,
    signer: owner.challenge.deviceId,
    change: {
      kind: 'upgrade',
      requiresRotation: true,
      members: [owner, peer].map(({ challenge }) => ({ challenge, memberKind: 'device' })),
    },
  };
  const upgraded = await nextMembership(crypto, payload);
  const signature = await sign(owner.pair.privateKey, membershipMessage(payload));
  const genesis = { version: 2 as const, payload, next: upgraded.pin.checkpoint, signature };

  expect(upgraded.rotating).toBe(true);
  expect(upgraded.members.get(owner.challenge.deviceId)?.challenge).toEqual(owner.challenge);

  const challenge = { ...owner.challenge, key: current };
  const proof = await sign(owner.pair.privateKey, deviceProofMessage(challenge));

  await expect(
    nextMembership(crypto, {
      ...payload,
      epoch: 1,
      change: { kind: 'bootstrap', proof: { ...challenge, proof }, memberKind: 'device' },
    }),
  ).rejects.toMatchObject({ code: 'corrupt' });

  const removed = await record(owner, { kind: 'revoke', deviceIds: [peer.challenge.deviceId] }, upgraded);
  const nextDelivery = await delivery(owner.challenge, 3);
  const rotated = await record(owner, { kind: 'rotate', deliveries: [nextDelivery] }, removed.head);

  await expect(
    verifyMembershipLog(
      crypto,
      { ownerId, records: [genesis, removed.signed, rotated.signed] },
      upgraded.pin,
      ownerId,
      rotated.head.key,
    ),
  ).resolves.toEqual(rotated.head);
});
