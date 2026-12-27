import { expect, it } from 'vitest';

import { browser, prepare, vector, type FixtureWindow } from './support/browser';

it('rolls back an interrupted PIN swap and atomically removes every superseded wrapper across tabs', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async ({ wrapped }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const { ownerId } = wrapped.context;
      const oldPin = '123456';
      const newPin = '234567';
      const unlock = (pin: string) => new api.PinUnlock(async () => new TextEncoder().encode(pin));
      const old = {
        ...wrapped.context,
        method: 'pin-argon2id' as const,
        use: undefined,
        methodId: api.createPinMethodId(crypto),
        key: { ...wrapped.context.key, generation: 2 },
      };
      const next = { ...old, deviceId: crypto.randomUUID(), methodId: api.createPinMethodId(crypto) };
      const other = { ...old, key: { ...old.key, domain: 'other' }, deviceId: crypto.randomUUID() };
      const storage = await api.IndexedDbVaultStorage.open(indexedDB, ownerId, { localPasskeys: true });
      const second = await api.IndexedDbVaultStorage.open(indexedDB, ownerId, { localPasskeys: true });
      const replica = await api.IndexedDbReplicaStorage.open(indexedDB, ownerId);
      const replacementReplica = await api.IndexedDbReplicaStorage.open(indexedDB, ownerId);
      const cipher = new api.WebCryptoCipher(crypto);
      const active = new api.BrowserVault(ownerId, storage, unlock(oldPin), cipher);
      const oldCustody = new api.DeviceCustody(storage, old, unlock(oldPin), crypto);
      const newUnlock = unlock(newPin);
      const staged = new api.DeviceCustody(second, next, newUnlock, crypto);
      const signal = new AbortController().signal;
      const enrolled = new Set([old.deviceId, next.deviceId]);
      const roster = { epoch: 4, devices: enrolled, enrolled };
      const raw = new Uint8Array(32).fill(7);
      const keyId = (context: typeof old) => contracts.keyDomainId(ownerId, context.key);
      // eslint-disable-next-line unicorn/consistent-function-scoping -- Playwright serializes the page callback.
      const outcome = async (operation: Promise<unknown>) =>
        operation.then(
          () => 'ok',
          (error: { code: string }) => error.code,
        );

      try {
        await active.install(old, raw);

        await active.installHistory({ ...old.key, generation: 1 }, raw);

        await oldCustody.unlock(true);

        const passkey = { secret: async () => new Uint8Array(32).fill(5), cancel: () => undefined };

        await active.addLocalAlternate(
          { ...old, method: 'passkey-prf', use: 'personal' as const, methodId: 'AQ' },
          passkey,
          signal,
        );

        const previous = await storage.getKey(keyId(old));

        if (!previous) {
          throw new Error('Missing synthetic primary wrapper');
        }

        const otherWrapper = await cipher.wrap(raw, raw, other);
        const id = api.replicaId(ownerId, old.key, old.key.scope);
        const draftKey = JSON.stringify([id, old.deviceId, crypto.randomUUID()]);
        const checkpoint = api.encodeBytes(new Uint8Array(32).fill(8));
        const pin = { epoch: 3, checkpoint };
        const context = {
          key: old.key,
          target: old.key.scope,
          objectId: crypto.randomUUID(),
          schemaVersion: 1,
          revision: 1,
          kind: 'record' as const,
          previousCheckpoint: null,
        };
        const unitId = contracts.vaultUnitId(ownerId, context);
        const encryptionKey = await cipher.importDataKey(raw);
        const envelope = await cipher.seal(encryptionKey, context, new Uint8Array([1]));
        const operationId = contracts.createOperationId(crypto);
        const write = contracts.syncBatchSchema.parse({
          protocol: 2 as const,
          operationId,
          writes: [{ expectedRevision: 0, envelope }],
          head: { cursor: 0, checkpoint: null },
          authorization: {
            key: old.key,
            target: old.key.scope,
            deviceId: old.deviceId,
            operationId,
            epoch: pin.epoch,
            action: 'sync' as const,
            bodyHash: checkpoint,
            signature: api.encodeBytes(new Uint8Array(64)),
          },
        });

        await replica.advanceControl(id, { epoch: pin.epoch, generation: 2 });

        await replica.advanceMembership(id, undefined, pin);

        replica.fenceWrites((work) => oldCustody.withCurrentBinding(work));

        const encryptedDraft = await oldCustody.encryptLocalDraft(context.objectId, new Uint8Array([1]));
        const newerDraft = await oldCustody.encryptLocalDraft(context.objectId, new Uint8Array([2]));
        const consent = await api.webCryptoDigest(crypto)(JSON.stringify(encryptedDraft));

        await replica.saveLocalDraft(draftKey, undefined, encryptedDraft, () => undefined, id);

        await replica.enqueue(id, write);

        await storage.putUnit(unitId, 0, envelope);

        await storage.putKey(keyId(other), otherWrapper);

        const custody = await api.DeviceCustody.prepare(next, newUnlock, crypto, signal);

        await storage.stagePinReplacement({
          previous,
          recipient: next,
          recoveryDeviceId: crypto.randomUUID(),
          custody,
          expected: undefined,
          roster,
          signal,
        });

        await staged.unlock();

        const secret = await newUnlock.secret(next);
        const wrappers = await Promise.all(
          [1, 2].map((generation) => cipher.wrap(secret, raw, { ...next, key: { ...next.key, generation } })),
        );

        secret.fill(0);
        const oldContext = api.deviceCustodyContext(old);
        const native = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(`visomi-vault:${ownerId}`, 1);

          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const allUnits = () =>
          new Promise<unknown[]>((resolve, reject) => {
            const request = native.transaction('units').objectStore('units').getAll();

            request.onsuccess = () => resolve(request.result as unknown[]);
            request.onerror = () => reject(request.error);
          });
        const oldUnit = (unit: unknown) => (unit as { id: string }).id.startsWith('local-passkey:');
        const before = await allUnits();
        const cancel = new AbortController();
        const put = IDBObjectStore.prototype.put;
        let interrupted = false;

        // Abort after the resource and custody writes, at the final retirement marker request.
        IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
          const request = put.call(this, value, key);
          const row = value as { replacement?: { status: string } };

          if (row.replacement?.status === 'committed') {
            interrupted = true;
            cancel.abort();
          }

          return request;
        };

        try {
          const aborted = await outcome(
            storage.commitPinReplacement({ previous, recipient: next, wrappers, roster, signal: cancel.signal }),
          );
          const afterAbort = await allUnits();

          active.lock();

          await active.unlock(old);

          const oldAfterAbort = active.state;
          const stagedAfterAbort = await second.pinReplacement(ownerId, old.key);

          IDBObjectStore.prototype.put = put;

          const rejectedWithoutConsent = await outcome(
            storage.commitPinReplacement({
              previous,
              recipient: next,
              wrappers,
              roster,
              signal,
              validatePending: async () => {
                const draft = await replica.localDraft(draftKey);

                if (draft) {
                  throw new contracts.VaultError('revision-conflict');
                }
              },
            }),
          );
          let lateSave: Promise<string> | undefined;
          const validatePending = async () => {
            // The encrypted draft already exists in memory. Queue its replica write from another
            // connection while the swap owns the vault transaction, after its last draft read.
            const savedDraft = await replica.localDraft(draftKey);
            const digest = await api.webCryptoDigest(crypto)(JSON.stringify(savedDraft));

            if (digest !== consent) {
              throw new contracts.VaultError('revision-conflict');
            }

            lateSave ??= outcome(replica.saveLocalDraft(draftKey, encryptedDraft, newerDraft, () => undefined, id));
          };
          const race = await Promise.all(
            [storage, second].map((tab) =>
              outcome(
                tab.commitPinReplacement({
                  previous,
                  recipient: next,
                  wrappers,
                  roster,
                  signal,
                  validatePending,
                  draft: { deviceId: old.deviceId, digest: consent },
                }),
              ),
            ),
          );
          const staleDraft = await lateSave;
          const staleSign = await outcome(oldCustody.sign(write.authorization));
          const staleEnqueue = await outcome(replica.enqueue(id, write));
          const afterCommit = await allUnits();
          const activeWrapper = await second.getLatestKey(ownerId, next.key);

          if (!activeWrapper) {
            throw new Error('Missing replacement wrapper');
          }

          const installed = new api.BrowserVault(ownerId, second, unlock(newPin), cipher);
          const stale = new api.BrowserVault(ownerId, second, unlock(oldPin), cipher);

          try {
            const oldRejected = await outcome(stale.unlock(activeWrapper.context));

            await installed.unlock(activeWrapper.context);

            const history = await installed.hasHistory({ ...next.key, generation: 1 });
            const receipt = await second.pinReplacement(ownerId, old.key);
            const oldCustodyWrapper = await second.getKey(contracts.keyDomainId(ownerId, oldContext.key));
            const otherAfter = await second.getKey(keyId(other));
            const retainedMembership = await replica.membershipPin(id);
            const retainedPin = await replica.pin(id);
            const retainedWrite = await replica.pending(id);
            const retainedUnit = await second.getUnit(unitId);
            const savedDraft = await replica.localDraft(draftKey);

            replacementReplica.fenceWrites((work) => staged.withCurrentBinding(work));

            const wrongDraftDelete = await outcome(
              replacementReplica.saveLocalDraft(draftKey, newerDraft, undefined, () => undefined, id),
            );

            await replacementReplica.saveLocalDraft(draftKey, encryptedDraft, undefined, () => undefined, id);

            const deleted = await replica.localDraft(draftKey);
            const committed = receipt as Extract<typeof receipt, { status: 'committed' }>;
            const started = await storage.advancePinRetirements({ expected: committed, finished: new Set(), signal });
            const reloaded = await second.pinReplacement(ownerId, old.key);
            const staleRetirement = await outcome(
              second.advancePinRetirements({ expected: committed, finished: new Set([old.deviceId]), signal }),
            );
            const finished = await second.advancePinRetirements({
              expected: started,
              finished: new Set([old.deviceId]),
              signal,
            });

            return {
              aborted,
              interrupted,
              rejectedWithoutConsent,
              oldAfterAbort,
              stagedAfterAbort: stagedAfterAbort?.status,
              unitsRolledBack: JSON.stringify(before) === JSON.stringify(afterAbort),
              race: race.sort(),
              oldRejected,
              newAccepted: installed.state,
              staleDraft,
              staleSign,
              staleEnqueue,
              exactDraftRetained: JSON.stringify(savedDraft) === JSON.stringify(encryptedDraft),
              wrongDraftDelete,
              draftDeletedAfterSwap: deleted === undefined,
              history,
              alternatesRemoved: before.some(oldUnit) && afterCommit.every((unit) => !oldUnit(unit)),
              oldCustodyRemoved: oldCustodyWrapper === undefined,
              otherPreserved: JSON.stringify(otherAfter) === JSON.stringify(otherWrapper),
              pinsPreserved: retainedMembership?.checkpoint === checkpoint && retainedPin.epoch === pin.epoch,
              outboxPreserved: JSON.stringify(retainedWrite) === JSON.stringify(write),
              unitPreserved: retainedUnit?.ciphertext === envelope.ciphertext,
              retirement: receipt?.status === 'committed' && committed.retirements[0]?.deviceId === old.deviceId,
              retirementResumed: reloaded?.status === 'committed' && reloaded.pendingAccounted,
              staleRetirement,
              retirementFinished: finished.retirements.length === 0 && finished.draft?.deviceId === old.deviceId,
            };
          } finally {
            installed.close();
            stale.close();
          }
        } finally {
          IDBObjectStore.prototype.put = put;
          native.close();
        }
      } finally {
        raw.fill(0);
        staged.close();
        oldCustody.close();
        active.close();
        second.close();
        storage.close();
        replica.close();
        replacementReplica.close();
      }
    }, vector);

    expect(result).toEqual({
      aborted: 'cancelled',
      interrupted: true,
      rejectedWithoutConsent: 'revision-conflict',
      oldAfterAbort: 'ready',
      stagedAfterAbort: 'staged',
      unitsRolledBack: true,
      race: ['ok', 'revision-conflict'],
      oldRejected: 'pin-retry',
      newAccepted: 'ready',
      staleDraft: 'stale-operation',
      staleSign: 'stale-operation',
      staleEnqueue: 'stale-operation',
      exactDraftRetained: true,
      wrongDraftDelete: 'revision-conflict',
      draftDeletedAfterSwap: true,
      history: true,
      alternatesRemoved: true,
      oldCustodyRemoved: true,
      otherPreserved: true,
      pinsPreserved: true,
      outboxPreserved: true,
      unitPreserved: true,
      retirement: true,
      retirementResumed: true,
      staleRetirement: 'revision-conflict',
      retirementFinished: true,
    });
  } finally {
    await page.close();
  }
});

it('supersedes stale custody atomically, carries every possible approval, and clears the stage on workspace deletion', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async ({ wrapped }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const old = wrapped.context;
      const { ownerId } = old;
      const storage = await api.IndexedDbVaultStorage.open(indexedDB, ownerId);
      const second = await api.IndexedDbVaultStorage.open(indexedDB, ownerId);
      const cipher = new api.WebCryptoCipher(crypto);
      const raw = new Uint8Array(32).fill(5);
      const unlock = { secret: async () => Uint8Array.from(raw), cancel: () => undefined };
      const signal = new AbortController().signal;
      const recoveryDeviceId = crypto.randomUUID();
      const keyId = (context: typeof old) => contracts.keyDomainId(ownerId, context.key);
      const wrap = async (context: typeof old) => cipher.wrap(raw, raw, context);
      const options = async (
        previous: Awaited<ReturnType<typeof wrap>>,
        expected: Awaited<ReturnType<typeof storage.pinReplacement>>,
        epoch: number,
        devices: string[],
      ) => {
        const recipient = {
          ...previous.context,
          deviceId: crypto.randomUUID(),
          method: 'pin-argon2id' as const,
          use: undefined,
          methodId: api.createPinMethodId(crypto),
        };
        const custody = await api.DeviceCustody.prepare(recipient, unlock, crypto, signal);

        return {
          previous,
          recipient,
          recoveryDeviceId,
          custody,
          expected,
          roster: { epoch, devices: new Set(devices), enrolled: new Set(devices) },
          signal,
        };
      };
      // eslint-disable-next-line unicorn/consistent-function-scoping -- Playwright serializes the page callback.
      const outcome = async (operation: Promise<unknown>) =>
        operation.then(
          () => 'ok',
          (error: { code: string }) => error.code,
        );
      const custodyRows = async ({ wrapper, identity }: Awaited<ReturnType<typeof api.DeviceCustody.prepare>>) => {
        const wrapperRow = await second.getKey(keyId(wrapper.context));
        const unit = await second.getUnit(contracts.vaultUnitId(ownerId, identity.context));

        return Boolean(wrapperRow ?? unit);
      };

      try {
        const before = await wrap(old);

        await storage.putKey(keyId(old), before);

        const firstOptions = await options(before, undefined, 1, [old.deviceId]);
        const first = await storage.stagePinReplacement(firstOptions);

        await storage.markPinApproval({ stage: first, approvalEpoch: 2, signal });

        const firstMarked = await second.pinReplacement(ownerId, old.key);
        const rotated = { ...old, key: { ...old.key, generation: old.key.generation + 1 } };
        const previous = await wrap(rotated);

        await storage.putKey(keyId(rotated), previous);

        const nextOptions = await options(previous, firstMarked, 1, [old.deviceId]);
        const stale = await outcome(second.stagePinReplacement({ ...nextOptions, expected: first }));
        const abort = new AbortController();
        const put = IDBObjectStore.prototype.put;

        IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
          const request = put.call(this, value, key);
          const row = value as { replacement?: { status: string } };

          if (row.replacement?.status === 'staged') {
            abort.abort();
          }

          return request;
        };

        let aborted: string;

        try {
          const cancelled = await outcome(second.stagePinReplacement({ ...nextOptions, signal: abort.signal }));

          aborted = cancelled;
        } finally {
          IDBObjectStore.prototype.put = put;
        }

        const retainedAfterAbort = await custodyRows(firstOptions.custody);
        const rejectedCustodyAbsent = await custodyRows(nextOptions.custody);
        const next = await second.stagePinReplacement(nextOptions);
        const firstCustodyAfter = await custodyRows(firstOptions.custody);
        const afterSupersession = await storage.getLatestKey(ownerId, rotated.key);

        await storage.markPinApproval({ stage: next, approvalEpoch: 3, signal });

        const nextMarked = await storage.pinReplacement(ownerId, old.key);
        const thirdOptions = await options(previous, nextMarked, 2, [old.deviceId, first.recipient.deviceId]);
        const third = await storage.stagePinReplacement(thirdOptions);
        const nextCustodyAfter = await custodyRows(nextOptions.custody);
        const staleWrapper = await wrap(next.recipient);
        const currentWrapper = await wrap(third.recipient);
        const devices = [old.deviceId, first.recipient.deviceId, next.recipient.deviceId, third.recipient.deviceId];
        const roster = { epoch: 4, devices: new Set(devices), enrolled: new Set(devices) };
        const staleCommit = await outcome(
          second.commitPinReplacement({
            previous,
            recipient: next.recipient,
            wrappers: [staleWrapper],
            roster,
            signal,
          }),
        );
        const receipt = await storage.commitPinReplacement({
          previous,
          recipient: third.recipient,
          wrappers: [currentWrapper],
          roster,
          signal,
        });

        const againOptions = await options(currentWrapper, receipt, 2, [old.deviceId, first.recipient.deviceId]);
        const again = await second.stagePinReplacement(againOptions);
        const guard = await outcome(storage.deleteWorkspace(third.recipient, third.recipient.key.generation));
        const stillStaged = await second.pinReplacement(ownerId, old.key);
        const retainedByGuard = await custodyRows(againOptions.custody);

        await storage.deleteWorkspace(third.recipient);

        const erased = await second.pinReplacement(ownerId, old.key);
        const custodyAfterLeave = await custodyRows(againOptions.custody);

        await second.putKey(keyId(old), before);

        const rejoinOptions = await options(before, undefined, roster.epoch, devices);
        const rejoined = await second.stagePinReplacement(rejoinOptions);

        return {
          aborted,
          stale,
          retainedAfterAbort,
          rejectedCustodyAbsent: !rejectedCustodyAbsent,
          firstCustodyRemoved: !firstCustodyAfter,
          nextCustodyRemoved: !nextCustodyAfter,
          activePreserved: afterSupersession?.ciphertext === previous.ciphertext,
          pendingUntilVerified: next.retirements[0]?.approvalEpoch === 2 && third.retirements[1]?.approvalEpoch === 3,
          staleCommit,
          allOrphansRetained:
            receipt.retirements
              .map(({ deviceId }) => deviceId)
              .sort()
              .join() === devices.slice(0, 3).sort().join(),
          oldRetirementsCarried: JSON.stringify(again.retirements) === JSON.stringify(receipt.retirements),
          guard,
          guardPreservedStage: stillStaged?.recipient.deviceId === again.recipient.deviceId && retainedByGuard,
          erased: erased === undefined && !custodyAfterLeave,
          rejoined: rejoined.retirements.length === 0,
        };
      } finally {
        raw.fill(0);
        storage.close();
        second.close();
      }
    }, vector);

    expect(result).toEqual({
      aborted: 'cancelled',
      stale: 'revision-conflict',
      retainedAfterAbort: true,
      rejectedCustodyAbsent: true,
      firstCustodyRemoved: true,
      nextCustodyRemoved: true,
      activePreserved: true,
      pendingUntilVerified: true,
      staleCommit: 'revision-conflict',
      allOrphansRetained: true,
      oldRetirementsCarried: true,
      guard: 'revision-conflict',
      guardPreservedStage: true,
      erased: true,
      rejoined: true,
    });
  } finally {
    await page.close();
  }
});
