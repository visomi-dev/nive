import { readFileSync } from 'node:fs';

import type { MembershipPin, SyncRecovery } from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';

import { browser, prepare, type FixtureWindow } from './support/browser';

const fixture = (file: string) =>
  JSON.parse(readFileSync(new URL(`../../../../shared/db/fixtures/${file}.json`, import.meta.url), 'utf8'));
const vectors = fixture('checkpoint-v1') as {
  membership: { ownerId: string };
  membershipPin: MembershipPin;
  live: SyncRecovery;
  dataKeyHex: string;
};
const { signingPrivatePkcs8 } = fixture('devices-v1') as { signingPrivatePkcs8: string };

it('authenticates a signed compacted checkpoint containing a Personal job key', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const installed = await page.evaluate(
      async ({ vectors: v, signingPrivatePkcs8: pkcs8 }) => {
        const { api, contracts, assistantJobKeyObjectId, sealJobKeyFixture } = (globalThis as FixtureWindow)
          .fixtureModules;
        const membershipCrypto = api.membershipCrypto(crypto);
        const { authorization: anchor } = v.live.proof;
        const { key, target } = anchor;
        const accountId = v.membership.ownerId;

        if (target.kind !== 'resource') {
          return false;
        }

        const membershipHead = await contracts.verifyMembershipLog(
          membershipCrypto,
          v.membership,
          v.membershipPin,
          accountId,
          key,
        );
        const membership = {
          head: membershipHead,
          records: contracts.membershipLogSchema.parse(v.membership).records,
        };
        const signing = await crypto.subtle.importKey(
          'pkcs8',
          api.decodeBytes(pkcs8, Math.floor((pkcs8.length * 6) / 8)),
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['sign'],
        );
        const cipher = new api.WebCryptoCipher(crypto);
        const dek = Uint8Array.from(v.dataKeyHex.match(/../g)!, (value) => parseInt(value, 16));
        const aes = await cipher.importDataKey(dek);

        dek.fill(0);
        const objectId = await assistantJobKeyObjectId(crypto, {
          accountId,
          tenantId: target.tenantId,
          vaultId: target.resourceId,
          jobId: crypto.randomUUID(),
        });
        const root = crypto.getRandomValues(new Uint8Array(32));
        const envelope = await sealJobKeyFixture(
          aes,
          {
            objectId,
            key,
            target,
            schemaVersion: 1,
            revision: 1,
            kind: contracts.assistantJobKeyKind,
            previousCheckpoint: null,
          },
          root,
        );

        root.fill(0);

        const digest = membershipCrypto.digest;
        const checkpoint = await digest(contracts.syncCheckpointMessage(1, null, envelope));
        const head = { cursor: 1, checkpoint };
        const units = [contracts.syncStateUnit(envelope)];
        const stateDigest = await contracts.syncStateDigest(units, head, key, target, digest);
        const body = {
          head,
          membershipCheckpoint: v.live.proof.membershipCheckpoint,
          stateDigest,
        };
        const bodyHash = await digest(JSON.stringify(contracts.syncStateBody(body)));
        const unsigned = { ...anchor, bodyHash };
        const signature = await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          signing,
          new TextEncoder().encode(contracts.deviceActionMessage(unsigned)),
        );
        const proof = {
          ...body,
          authorization: { ...unsigned, signature: api.encodeBytes(new Uint8Array(signature)) },
        };
        const store = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
        const replica = new api.SyncReplica('recovery', key, target, {
          store,
          digest,
          authenticate: async (candidate) => {
            const clear = await cipher.open(aes, candidate.context, candidate);

            clear.fill(0);
          },
          checkpoints: {
            crypto: membershipCrypto,
            membership: () => membership,
            deviceId: anchor.deviceId,
            publish: async () => undefined,
          },
          transport: {
            pull: async ({ cursor }) =>
              cursor === 0
                ? { protocol: 2, floor: head, proof, units }
                : { protocol: 2, generation: 1, epoch: 1, phase: 'ready', head, events: [], more: false },
            push: async () => undefined,
          },
        });

        try {
          await replica.pull(true);

          const pin = await store.pin('recovery');
          const unit = await store.unit('recovery', objectId);

          return pin.cursor === 1 && unit?.ciphertext === envelope.ciphertext;
        } finally {
          replica.stop();
          store.close();
        }
      },
      { vectors, signingPrivatePkcs8 },
    );

    expect(installed).toBe(true);
  } finally {
    await page.close();
  }
});
