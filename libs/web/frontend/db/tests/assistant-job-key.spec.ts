import type { DataContext, DataEnvelope, SyncEvent } from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';

import { browser, prepare, vector, type FixtureWindow } from './support/browser';

it('syncs a Personal job key, preserves encrypted custody and rejects generic or unauthorized opens', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async ({ wrapped }) => {
      const { api, contracts, assistantJobKeyObjectId, sealJobKeyFixture } = (globalThis as FixtureWindow)
        .fixtureModules;
      const accountId = crypto.randomUUID();
      const expected = {
        accountId,
        tenantId: crypto.randomUUID(),
        vaultId: crypto.randomUUID(),
        jobId: crypto.randomUUID(),
      };
      const key = {
        ...contracts.vaultLocalKey({
          product: 'synthetic-example',
          tenantId: expected.tenantId,
          scopeId: expected.vaultId,
        }),
        generation: 1,
      };
      const binding = { ...wrapped.context, key, ownerId: accountId, origin: location.origin };
      const unlock = { secret: async () => new Uint8Array(32).fill(9), cancel: () => undefined };
      const store = await api.IndexedDbVaultStorage.open(indexedDB, crypto.randomUUID());
      const replicaStore = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
      const cipher = new api.WebCryptoCipher(crypto);
      const vault = new api.BrowserVault(accountId, store, unlock, cipher);
      const dek = crypto.getRandomValues(new Uint8Array(32));
      const root = crypto.getRandomValues(new Uint8Array(32));
      const dataKey = await cipher.importDataKey(dek);
      const objectId = await assistantJobKeyObjectId(crypto, expected);
      const digest = api.webCryptoDigest(crypto);
      const context: DataContext = {
        key,
        target: key.scope,
        objectId,
        kind: contracts.assistantJobKeyKind,
        schemaVersion: 1,
        revision: 1,
        previousCheckpoint: null,
      };
      const envelope = await sealJobKeyFixture(dataKey, context, root);
      const events: SyncEvent[] = [];
      const outcome = async (work: () => Promise<unknown>) => {
        try {
          await work();

          return 'accepted';
        } catch (error) {
          return error instanceof contracts.VaultError || error instanceof contracts.CryptoContractError
            ? error.code
            : 'unexpected';
        }
      };

      await vault.install(binding, dek);

      dek.fill(0);

      const append = async (value: DataEnvelope) => {
        const cursor = events.length + 1;
        const { previousCheckpoint } = value.context;
        const checkpoint = await digest(contracts.syncCheckpointMessage(cursor, previousCheckpoint, value));

        events.push({ cursor, checkpoint, previousCheckpoint, envelope: value });
      };

      await append(envelope);

      const ordinaryContext = {
        ...context,
        objectId: crypto.randomUUID(),
        kind: 'record' as const,
        previousCheckpoint: events[0].checkpoint,
      };
      const ordinary = await cipher.seal(dataKey, ordinaryContext, new TextEncoder().encode('Synthetic ledger'));

      await append(ordinary);

      let revoked = false;
      const replica = new api.SyncReplica('personal', key, key.scope, {
        store: replicaStore,
        digest,
        authenticate: async (candidate) => {
          api.validateVaultEnvelope(binding, candidate, true);

          await vault.authenticateEnvelope(candidate);
        },
        transport: {
          push: async () => undefined,
          pull: async ({ cursor }) => {
            if (revoked) {
              throw new contracts.VaultError('device-approval-required');
            }

            return {
              protocol: 2,
              generation: 1,
              epoch: 1,
              phase: 'ready',
              more: false,
              head: { cursor: events.length, checkpoint: events.at(-1)!.checkpoint },
              events: events.slice(cursor),
            };
          },
        },
      });
      const pull: Parameters<typeof vault.openAssistantJobKey>[2] = async (selected, id) => {
        if (selected.deviceId !== binding.deviceId) {
          throw new contracts.VaultError('device-approval-required');
        }

        const head = await replica.pull(true);

        const revision = await replicaStore.revision('personal', id);
        const committed = await replicaStore.unit('personal', id);

        return { generation: head.generation, workspace: 'personal', revision, envelope: committed };
      };
      const signal = new AbortController().signal;
      const open = (job = expected, read = pull) => vault.openAssistantJobKey(crypto, job, read, signal);
      const decoded = await open();
      const matched = decoded.root.every((byte, i) => byte === root[i]);

      decoded.root.fill(0);
      const pin = await replicaStore.pin('personal');
      const unit = await replicaStore.unit('personal', objectId);
      const advanced = pin.cursor === 2;
      const retained = unit?.ciphertext === envelope.ciphertext;
      const hidden = await outcome(() => vault.decrypt(context, envelope));
      const writerDisabled = await outcome(() => vault.seal(context, root));
      const otherAccount = await outcome(() => open({ ...expected, accountId: crypto.randomUUID() }));
      const otherVault = await outcome(() => open({ ...expected, vaultId: crypto.randomUUID() }));
      const otherJob = await outcome(() => open({ ...expected, jobId: crypto.randomUUID() }));
      const household = await outcome(async () => api.validateVaultEnvelope(binding, envelope));
      const householdRead = await outcome(() =>
        open(expected, async (...args) => {
          const current = await pull(...args);

          return { ...current, workspace: 'family' };
        }),
      );
      const changed = await outcome(() =>
        open(expected, async (...args) => {
          const current = await pull(...args);

          return { ...current, envelope: { ...envelope, nonce: api.encodeBytes(new Uint8Array(12)) } };
        }),
      );

      revoked = true;
      const denied = await outcome(() => open());

      revoked = false;

      await store.putUnit(contracts.vaultUnitId(accountId, context), 0, envelope);

      const devices = new api.WebCryptoDevices(crypto);
      const identity = await devices.createIdentity();
      const publicKeys = await devices.publicKeys(identity);
      const linkedBinding = { ...binding, deviceId: crypto.randomUUID() };
      const recipient = {
        key,
        ownerId: accountId,
        deviceId: linkedBinding.deviceId,
        requestId: crypto.randomUUID(),
        challenge: api.encodeBytes(new Uint8Array(32)),
        fingerprint: api.encodeBytes(new Uint8Array(32).fill(1)),
        encryption: publicKeys.encryption,
      };
      const delivery = await vault.deliver(recipient, devices);
      const linkedDek = await devices.open(identity.encryption.privateKey, recipient, delivery);
      const linkedStore = await api.IndexedDbVaultStorage.open(indexedDB, crypto.randomUUID());
      const linked = new api.BrowserVault(accountId, linkedStore, unlock, cipher);

      await linked.install(linkedBinding, linkedDek);

      linkedDek.fill(0);
      const readLinked = (generation: number) =>
        linked.openAssistantJobKey(
          crypto,
          expected,
          async (_selected, id) => {
            const revision = await replicaStore.revision('personal', id);
            const current = await replicaStore.unit('personal', id);

            return { generation, workspace: 'personal', revision, envelope: current };
          },
          signal,
        );
      const linkedRoot = await readLinked(1);
      const linkedMatch = linkedRoot.root.every((byte, i) => byte === root[i]);

      linkedRoot.root.fill(0);

      const next = { ...linkedBinding, key: { ...key, generation: 2 } };
      const nextDek = crypto.getRandomValues(new Uint8Array(32));

      await linked.advanceGeneration(next, nextDek, true);

      nextDek.fill(0);
      const rotatedRoot = await readLinked(2);
      const rotatedMatch = rotatedRoot.root.every((byte, i) => byte === root[i]);

      rotatedRoot.root.fill(0);
      linked.close();
      linkedStore.close();

      const backup = await api.exportEncryptedBackup(store, binding, [context], 'personal');
      const restoredStore = await api.IndexedDbVaultStorage.open(indexedDB, crypto.randomUUID());

      await api.restoreEncryptedBackup(restoredStore, binding, 1, backup, 'personal');

      const restoredUnit = await restoredStore.getUnit(contracts.vaultUnitId(accountId, context));
      const restored = restoredUnit?.ciphertext === envelope.ciphertext;

      const tombstone = await cipher.seal(
        dataKey,
        {
          ...context,
          kind: 'tombstone',
          revision: 2,
          previousCheckpoint: events[1].checkpoint,
        },
        new Uint8Array(),
      );

      await append(tombstone);

      await replica.pull(true);

      const deleted = await outcome(() => open());

      vault.lock();
      const locked = await outcome(() => open());
      const encoded = api.encodeBytes(root);
      const clearMarkers = [
        String.fromCharCode(...root),
        encoded,
        btoa(String.fromCharCode(...root)),
        Array.from(root, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      ];
      const surfaces = JSON.stringify({
        backup,
        hidden,
        writerDisabled,
        otherAccount,
        otherVault,
        otherJob,
        household,
        householdRead,
        changed,
        denied,
        deleted,
        locked,
      });
      const clean = clearMarkers.every((marker) => !surfaces.includes(marker));

      root.fill(0);
      vault.close();
      store.close();
      replicaStore.close();
      restoredStore.close();

      return {
        matched,
        advanced,
        retained,
        restored,
        clean,
        linkedMatch,
        rotatedMatch,
        hidden,
        writerDisabled,
        otherAccount,
        otherVault,
        otherJob,
        household,
        householdRead,
        changed,
        denied,
        deleted,
        locked,
      };
    }, vector);

    expect(result).toEqual({
      matched: true,
      advanced: true,
      retained: true,
      restored: true,
      clean: true,
      linkedMatch: true,
      rotatedMatch: true,
      hidden: 'unsupported-version',
      writerDisabled: 'unsupported-version',
      otherAccount: 'unavailable',
      otherVault: 'unavailable',
      otherJob: 'unavailable',
      household: 'unsupported-version',
      householdRead: 'unavailable',
      changed: 'unavailable',
      denied: 'unavailable',
      deleted: 'unavailable',
      locked: 'locked',
    });
  } finally {
    await page.close();
  }
});
