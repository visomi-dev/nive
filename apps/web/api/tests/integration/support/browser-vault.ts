import type { DeviceProof, KeyDomain, MembershipPin, MembershipRosterEntry } from '@visomi-stack/shared-db';

import type { FixtureHost, ProtocolBrowser } from './browser-server';

/** Opens separate local storage and custody in each synthetic browser profile. */
export function initializeBrowserVault(
  client: ProtocolBrowser,
  options: { key: KeyDomain; ownerId: string; csrf: string; path: string; bootstrap: boolean; usePin: boolean },
) {
  return client.page.evaluate(async ({ key, ownerId, csrf, path, bootstrap, usePin }) => {
    const host = globalThis as FixtureHost;
    const { api, contracts } = host.modules;
    const environment = {
      origin: location.origin,
      rpId: location.hostname,
      credentials: navigator.credentials,
      crypto,
    };
    const createPasskey = (signal = new AbortController().signal) => api.createPrfCredential(environment, signal);
    const resultCode = (error: unknown) => (error instanceof contracts.VaultError ? error.code : 'unexpected');

    if (usePin) {
      const capability = await createPasskey().then(() => 'available', resultCode);

      if (capability !== 'unsupported-prf') {
        throw new Error('synthetic_prf_expected_unavailable');
      }
    } else {
      const controller = new AbortController();
      const pending = createPasskey(controller.signal).then(() => 'available', resultCode);

      controller.abort();
      const cancelled = await pending;

      if (cancelled !== 'cancelled') {
        throw new Error('synthetic_prf_expected_cancelled');
      }
    }

    const methodId = await (usePin ? api.createPinMethodId(crypto) : createPasskey());
    const binding = contracts.wrappingContextSchema.parse({
      key,
      ownerId,
      deviceId: crypto.randomUUID(),
      method: usePin ? api.pinMethod : 'passkey-prf',
      ...(usePin ? {} : { use: 'personal' }),
      methodId,
      origin: location.origin,
    });
    let correctPin = true;
    const unlocker = () =>
      usePin
        ? new api.PinUnlock(async () => new TextEncoder().encode(correctPin ? '406207' : '406208'))
        : new api.PrfUnlock(environment);
    const storage = await api.IndexedDbVaultStorage.open(indexedDB, ownerId);
    const vault = new api.BrowserVault(ownerId, storage, unlocker(), new api.WebCryptoCipher(crypto));

    if (bootstrap) {
      await vault.initialize(binding);
    }

    const custodyStorage = await api.IndexedDbVaultStorage.open(indexedDB, ownerId);
    const custody = new api.DeviceCustody(custodyStorage, binding, unlocker(), crypto);

    await custody.unlock(true);

    const keys = await custody.publicKeys();
    const request = await fetch(`${path}/devices/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ deviceId: binding.deviceId, keys }),
    });

    if (!request.ok) {
      throw new Error('synthetic_device_request_failed');
    }

    const raw = await request.json();
    const challenge = await custody.prove(contracts.deviceChallengeSchema.parse(raw));

    let membershipPin;

    if (bootstrap) {
      const primary = await custody.signMembership({
        ownerId,
        key,
        signer: binding.deviceId,
        epoch: 1,
        previous: null,
        change: { kind: 'bootstrap', proof: challenge, memberKind: 'device' },
      });

      membershipPin = { epoch: 1, checkpoint: primary.next };
      const registered = await fetch(`${path}/devices/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ primary }),
      });

      if (!registered.ok) {
        throw new Error('synthetic_bootstrap_failed');
      }
    }

    const replicaStorage = await api.IndexedDbReplicaStorage.open(indexedDB, ownerId);

    host.client = { binding, vault, custody, challenge, storage: replicaStorage, path, csrf, membershipPin };

    if (usePin) {
      host.client.enterPin = (correct) => {
        correctPin = correct;
      };
    }

    const fingerprint = await new api.WebCryptoDevices(crypto).fingerprint(challenge);

    return { proof: challenge, fingerprint, method: binding.method };
  }, options);
}

export function approveBrowserRecipient(owner: ProtocolBrowser, proof: DeviceProof, verifiedFingerprint: string) {
  return owner.page.evaluate(
    async ({
      proof: deviceProof,
      verifiedFingerprint: expectedFingerprint,
    }: {
      proof: DeviceProof;
      verifiedFingerprint: string;
    }) => {
      const host = globalThis as FixtureHost;
      const { api, contracts } = host.modules;
      const client = host.client;
      const devices = new api.WebCryptoDevices(crypto);
      const fingerprint = await devices.fingerprint(deviceProof);

      if (fingerprint !== expectedFingerprint) {
        throw new Error('synthetic_recipient_fingerprint_mismatch');
      }

      const binding = {
        key: deviceProof.key,
        ownerId: deviceProof.ownerId,
        deviceId: deviceProof.deviceId,
        requestId: deviceProof.requestId,
        challenge: deviceProof.challenge,
        fingerprint,
        encryption: deviceProof.keys.encryption,
      };
      const delivery = await client.vault.deliver(binding, devices);
      const roster = await fetch(`${client.path}/devices`);
      const { membership } = await roster.json();

      if (!client.membershipPin) {
        throw new Error('synthetic_membership_pin_required');
      }

      const head = await contracts.verifyMembershipLog(
        api.membershipCrypto(crypto),
        membership,
        client.membershipPin,
        client.binding.ownerId,
        client.binding.key,
      );
      const record = await client.custody.signMembership(
        {
          ownerId: head.ownerId,
          key: head.key,
          signer: client.binding.deviceId,
          previous: head.pin.checkpoint,
          epoch: head.pin.epoch + 1,
          change: { kind: 'approve', memberKind: 'device', proof: deviceProof, delivery },
        },
        head,
      );
      const approved = await fetch(`${client.path}/devices/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': client.csrf },
        body: JSON.stringify(record),
      });

      if (!approved.ok) {
        throw new Error('synthetic_approval_failed');
      }

      const keys = await client.custody.publicKeys();

      const pin = { deviceId: client.binding.deviceId, signing: keys.signing, membership: head.pin };
      const signer = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(JSON.stringify([head.ownerId, pin])),
      );

      return { pin, fingerprint: api.encodeBytes(new Uint8Array(signer)) };
    },
    { proof, verifiedFingerprint },
  );
}

export function installBrowserDelivery(member: ProtocolBrowser, verifiedFingerprint: string) {
  return member.page.evaluate(async (expectedFingerprint) => {
    const {
      client,
      modules: { api, contracts },
    } = globalThis as FixtureHost;
    const response = await fetch(`${client.path}/devices/${client.binding.deviceId}/delivery`);
    const roster = await fetch(`${client.path}/devices`);

    if (!response.ok || !roster.ok) {
      throw new Error('synthetic_delivery_failed');
    }

    const responseBody = await response.json();

    const record = contracts.membershipRecordSchema.parse(responseBody);
    const rosterBody = await roster.json();
    const log = contracts.membershipLogSchema.parse(rosterBody.membership);
    const { change, previous, epoch } = record.payload;
    const devices: (MembershipRosterEntry & { revokedAt: string | null })[] = rosterBody.devices;
    const signer = devices.find(({ id }) => id === record.payload.signer);
    const pin = contracts.signingPinSchema.parse({
      deviceId: signer?.id,
      signing: signer?.signing,
      membership: { epoch: epoch - 1, checkpoint: previous },
    });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([log.ownerId, pin])));

    if (!pin.membership || api.encodeBytes(new Uint8Array(digest)) !== expectedFingerprint) {
      throw new Error('synthetic_approver_fingerprint_mismatch');
    }

    // The fingerprint authenticates the scope owner. The recipient account owns its local custody.
    const head = await contracts.verifyMembershipLog(
      api.membershipCrypto(crypto),
      log,
      pin.membership,
      log.ownerId,
      client.binding.key,
    );

    contracts.requireMembershipRoster(
      head,
      devices
        .filter(({ revokedAt }) => !revokedAt)
        .map(({ id, ownerId, signing, encryption }) => ({
          id,
          ownerId,
          signing,
          encryption,
        })),
    );

    if (
      head.members.get(client.binding.deviceId)?.challenge.ownerId !== client.binding.ownerId ||
      change.kind !== 'approve' ||
      log.records.every(
        (entry) =>
          !(
            entry.next === record.next &&
            entry.signature === record.signature &&
            contracts.membershipMessage(entry.payload) === contracts.membershipMessage(record.payload)
          ),
      )
    ) {
      throw new Error('synthetic_delivery_failed');
    }

    const challenge = client.challenge;
    const fingerprint = await new api.WebCryptoDevices(crypto).fingerprint(challenge);
    const expected = {
      key: challenge.key,
      ownerId: challenge.ownerId,
      deviceId: challenge.deviceId,
      requestId: challenge.requestId,
      challenge: challenge.challenge,
      fingerprint,
      encryption: challenge.keys.encryption,
    };
    const key = await client.custody.openMembership(expected, change.delivery);

    try {
      await client.vault.install(client.binding, key);
    } finally {
      key.fill(0);
    }

    return record.payload.epoch;
  }, verifiedFingerprint);
}

export function connectBrowserReplica(browser: ProtocolBrowser, minimumEpoch: number, recoveryPin?: MembershipPin) {
  return browser.page.evaluate(
    async ({ targetEpoch, recoveryPin: trusted }) => {
      const host = globalThis as FixtureHost;
      const {
        client,
        modules: { api, contracts, signFixturePull },
      } = host;
      const id = api.replicaId(client.binding.ownerId, client.binding.key, client.binding.key.scope);
      const transport = async (path: string, body: unknown, signal: AbortSignal) => {
        const response = await fetch(`${client.path}/sync/${path}`, {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json', 'x-csrf-token': client.csrf },
          body: JSON.stringify(body),
        });

        const result = await response.json();

        if (!response.ok) {
          throw new Error(`synthetic_sync_rejected ${response.status} ${result.error}`);
        }

        return result;
      };

      const readMembership = async (pin: MembershipPin) => {
        const response = await fetch(`${client.path}/devices`);
        const raw: unknown = await response.json();
        const roster = contracts.rosterSchema.parse(raw);
        const records = roster.membership.records;
        const head = await contracts.verifyMembershipLog(
          api.membershipCrypto(crypto),
          roster.membership,
          pin,
          client.binding.ownerId,
          client.binding.key,
        );

        return { head, records };
      };
      const membership = await (trusted && readMembership(trusted));

      client.replica = new api.SyncReplica(id, client.binding.key, client.binding.key.scope, {
        store: client.storage,
        transport: {
          pull: async (head, signal) => {
            const request = await signFixturePull(client, head, targetEpoch, Boolean(membership));

            return transport('pull', request, signal);
          },
          push: (value, signal) => transport('push', value, signal),
        },
        digest: api.webCryptoDigest(crypto),
        authenticate: async (envelope) => {
          const clear = await client.vault.decrypt(envelope.context, envelope);

          clear.fill(0);
        },
        minimumEpoch: targetEpoch,
        ...(membership && {
          checkpoints: {
            crypto: api.membershipCrypto(crypto),
            membership: () => membership,
            deviceId: client.binding.deviceId,
            publish: async (head, stateDigest, signal) => {
              const proof = { head, stateDigest, membershipCheckpoint: membership.head.pin.checkpoint };
              const authorization = await api.signSyncRequest(
                { crypto, binding: client.binding, custody: client.custody },
                targetEpoch,
                contracts.syncStateBody(proof),
                () => signal.throwIfAborted(),
              );

              await transport('checkpoint', { ...proof, authorization }, signal);
            },
          },
        }),
      });
    },
    { targetEpoch: minimumEpoch, recoveryPin },
  );
}
