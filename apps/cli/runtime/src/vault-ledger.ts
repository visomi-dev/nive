import {
  applyBootstrap,
  applyChangePlan,
  changePlanDigest,
  changePlanSummary,
  classifyFinanceChange,
  hasImportEffects,
  importDigest,
  importReplayDigest,
  localCalendarDate,
  previousFinanceWrite,
  previousValuationMinor,
  recordImportReplay,
  emptyLedger,
  ledgerSchema,
  LedgerStorageLimit,
  personalLedgerWriteCapacity,
  reuseStagedPersonalLedgerBlocks,
  diffPersonalLedger,
  parseLedger,
  personalLedgerObjectId,
  type BootstrapPlan,
  type ChangePlan,
  type Ledger,
} from '@nive/finance';
import { householdLedgerObjectId } from '@nive/household';
import {
  syncPageSchema,
  syncProtocol,
  syncReadBody,
  syncStateBody,
  type MembershipHead,
  type SyncStateMembership,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  membershipCrypto,
  type SyncObjectWrite,
  replicaId,
  signSyncRequest,
  SyncReplica,
  validateVaultEnvelope,
  webCryptoDigest,
} from '@visomi-stack/web-frontend-db';

import { financePlanDigest, financeReply, type FinanceQuery } from './finance-protocol';
import {
  runtimeImportPlanDigest,
  selectImportDecisions,
  type ImportSelections,
  type RuntimeImportBatch,
  type RuntimeImportPlan,
} from './import-plan';
import type { RuntimeCustody } from './vault-custody';
import { previewDebtPlan, requireDebtPlanCapacity } from './vault-debt-plan';
import {
  openLedgerEnvelope,
  prepareLedgerWrite,
  readHouseholdObject,
  readLedgerUnit,
  readPersonalLedgerLayout,
} from './vault-ledger-objects';
import { writeHousehold, legacyHouseholdWriteRevision, pendingAddsFirstAccount } from './vault-household-writes';
import { queryPersonal } from './vault-ledger-queries';
import { pushRuntimeWrite, vaultPath, VaultHttpError, type VaultHttp } from './vault-http';
import { importAccountReview, prepareVaultImport, reconcileVaultImport, type ImportSnapshot } from './vault-import';
import {
  acknowledgePending,
  publishLedgerWrite,
  PendingWriteQuotaError,
  reconcilePendingWrite,
  requireNoPendingBatch,
} from './vault-outbox';
import type { FileVaultStorage } from './vault-storage';

export class VaultLedger {
  private readonly replica: SyncReplica;
  private readonly id: string;
  private readonly objectId: string;
  private readonly binding: WrappingContext;
  private readonly householdBlocksEnabled: boolean;
  private readonly householdAccountsEnabled: boolean;

  constructor(
    private readonly storage: FileVaultStorage,
    private readonly custody: RuntimeCustody,
    membership: SyncStateMembership & { roster?: { householdBlocks?: boolean; householdAccounts?: true } },
    api: VaultHttp,
    private readonly signal: AbortSignal,
  ) {
    const { head } = membership;
    const { key } = head;
    const binding = { ...custody.binding, key };

    this.binding = binding;
    this.householdBlocksEnabled = storage.household && membership.roster?.householdBlocks === true;
    this.householdAccountsEnabled = membership.roster?.householdAccounts === true;
    const path = vaultPath(key);
    const current = () => signal.throwIfAborted();

    this.objectId = storage.household ? householdLedgerObjectId : personalLedgerObjectId;
    this.id = replicaId(binding.ownerId, key, key.scope);
    custody.vault.writer.begin(binding);
    this.replica = new SyncReplica(this.id, key, key.scope, {
      store: storage,
      digest: webCryptoDigest(crypto),
      minimumEpoch: head.pin.epoch,
      verifyState: storage.household
        ? async (unit) => {
            await readHouseholdObject(custody, binding, signal, unit);
          }
        : undefined,
      reconcileWriter: (accepted) => custody.vault.writer.reconcile(accepted, current),
      checkpoints: {
        crypto: membershipCrypto(crypto),
        membership: () => membership,
        deviceId: binding.deviceId,
        publish: async (position, stateDigest, lifetime) => {
          const requestSignal = AbortSignal.any([signal, lifetime]);
          const proof = { head: position, stateDigest, membershipCheckpoint: head.pin.checkpoint };
          const authorization = await signSyncRequest(
            { crypto, binding, custody: custody.device },
            head.pin.epoch,
            syncStateBody(proof),
            () => requestSignal.throwIfAborted(),
          );

          await api
            .request(`${path}/sync/checkpoint`, requestSignal, { ...proof, authorization })
            .catch((error: unknown) => {
              if (
                requestSignal.aborted ||
                !(error instanceof VaultHttpError) ||
                (error.status !== 409 && error.status !== 429 && error.status < 500)
              ) {
                throw error;
              }
            });
        },
      },
      authenticate: async (envelope) => {
        current();
        validateVaultEnvelope(binding, envelope);
        const bytes = await custody.vault.decrypt(envelope.context, envelope);

        bytes.fill(0);
        current();
      },
      transport: {
        pull: async (position, lifetime, capacity) => {
          const body = {
            protocols: [syncProtocol],
            head: position,
            limit: 100,
            writerState: true as const,
            ...(capacity && { capacity }),
            signedState: true as const,
          };
          const authorization = await signSyncRequest(
            { crypto, binding, custody: custody.device },
            head.pin.epoch,
            syncReadBody(body, api.csrf),
            current,
          );

          const response = await api.request(`${path}/sync/pull`, AbortSignal.any([signal, lifetime]), {
            ...body,
            authorization,
          });

          if (storage.household && !(response && typeof response === 'object' && 'floor' in response)) {
            const page = syncPageSchema.parse(response);

            if (page.phase !== 'ready') {
              throw new Error('rotation_pending');
            }
          }

          return response;
        },
        push: (value, lifetime) => pushRuntimeWrite(api, path, AbortSignal.any([signal, lifetime]), value),
      },
    });
  }

  async sync(allowQuotaRejection = false): Promise<void> {
    this.signal.throwIfAborted();

    const { storage, replica, id, signal } = this;

    await replica.pull(true);

    const pending = await storage.pending(id);

    if (!pending) {
      return;
    }

    const saved = await (storage.household ? this.readCachedHousehold() : undefined);

    if (storage.household && (pending.householdBlocks ? !this.householdBlocksEnabled : saved?.value.version === 3)) {
      await acknowledgePending(storage, id, pending.operationId);

      return;
    }

    // A retry of an approved write must still respect the current roster before publishing the first account.
    if (storage.household && !this.householdAccountsEnabled) {
      const blocked = await pendingAddsFirstAccount(pending, saved, (envelope) =>
        openLedgerEnvelope(this.custody, signal, envelope),
      );

      if (blocked) {
        return;
      }
    }

    try {
      await reconcilePendingWrite({ storage, replica, id, signal }, pending);
    } catch (error) {
      if (!allowQuotaRejection || !(error instanceof PendingWriteQuotaError)) {
        throw error;
      }
    }
  }

  async requireNoPendingWrite(): Promise<void> {
    await requireNoPendingBatch(this.storage, this.id);
  }

  async read(): Promise<Ledger | undefined> {
    const saved = await this.readObject();

    return saved && parseLedger(saved.value);
  }

  async counts() {
    const saved = await this.read();

    return {
      accounts: saved?.accounts.length ?? 0,
      transactions: saved?.movements.length ?? 0,
      budgets: saved?.budgets.length ?? 0,
    };
  }

  async discardPendingBatch() {
    const { storage, replica, id, signal } = this;
    const pending = await storage.pending(id);

    if (!pending) {
      return { status: 'no_pending_batch' };
    }

    await replica.pull(true);

    signal.throwIfAborted();

    const saved = await acknowledgePending(storage, id, pending.operationId);

    if (saved) {
      return { status: 'pending_batch_saved' };
    }

    await replica.resolve(pending.operationId, null);

    return { status: 'pending_batch_discarded' };
  }

  async readObject(allowQuotaRejection = false): Promise<{ revision: number; value: unknown } | undefined> {
    if (this.storage.household) {
      return this.readHousehold(allowQuotaRejection);
    }

    await this.sync(allowQuotaRejection);

    const saved = await readLedgerUnit(this.storage, this.custody, this.signal, this.id, this.objectId);

    if (!saved) {
      return undefined;
    }

    const { ledger } = await readPersonalLedgerLayout(saved.text, this.storage, this.custody, this.signal, this.id);

    return { revision: saved.revision, value: ledger };
  }

  async readHousehold(allowQuotaRejection = false) {
    await this.sync(allowQuotaRejection);

    const saved = await this.readCachedHousehold();

    return (
      saved && {
        revision: saved.revision,
        value: saved.value,
        ...(this.householdBlocksEnabled && { blocksEnabled: true as const }),
      }
    );
  }

  async initialize(head: MembershipHead): Promise<void> {
    await this.readObject(true);

    const [current, pending] = await Promise.all([
      this.storage.unit(this.id, personalLedgerObjectId),
      this.storage.pending(this.id),
    ]);

    if (!current && !pending) {
      await this.writeObject(head, emptyLedger(), 0);
    }
  }

  async bootstrap(head: MembershipHead, plan: BootstrapPlan, digest: string) {
    const { ledger, revision } = await this.readPersonalSnapshot();
    const updated = await applyBootstrap(ledger, plan, digest, () => crypto.randomUUID());

    if (updated === ledger) {
      return 'already_applied';
    }

    await this.writeObject(head, updated, revision);

    return 'applied';
  }

  async query(query: FinanceQuery) {
    const { ledger } = await this.readPersonalSnapshot();

    return query.query === 'import-profile'
      ? financeReply.parse({ status: 'import_profile', ownerRfc: ledger.ownerRfc ?? null })
      : queryPersonal(ledger, query);
  }

  async change(head: MembershipHead, plan: ChangePlan, approvedDigest?: string, requireApproval = false) {
    const { ledger, revision } = await this.readPersonalSnapshot();
    const digest = await changePlanDigest(plan);

    if (approvedDigest !== undefined && digest !== approvedDigest) {
      throw new Error('plan_changed');
    }

    const [operation] = plan.operations;
    const valuationIntent =
      approvedDigest === undefined &&
      plan.operations.length === 1 &&
      operation.kind === 'record_valuation' &&
      operation.expectedPreviousMinor === undefined;
    const previous = previousFinanceWrite(ledger, plan.requestId, digest, valuationIntent);

    if (previous) {
      return financeReply.parse({ status: 'applied', data: { results: previous } });
    }

    const today = localCalendarDate(new Date());
    const sensitive = classifyFinanceChange(ledger, plan.operations, today) === 'sensitive';
    const changesDebtPlan = plan.operations.some(
      ({ kind }) => kind === 'approve_debt_plan' || kind === 'cancel_debt_plan',
    );

    if ((sensitive || requireApproval) && !approvedDigest) {
      if (changesDebtPlan) {
        await previewDebtPlan(ledger, plan, today);
      }

      return financeReply.parse({
        status: 'approval_required',
        summary: changePlanSummary(plan),
        ...(requireApproval && { plan }),
        ...(valuationIntent && {
          plan: {
            requestId: plan.requestId,
            operations: [{ ...operation, expectedPreviousMinor: previousValuationMinor(ledger, operation.valuation) }],
          },
        }),
      });
    }

    const applied = await applyChangePlan(ledger, plan, digest, () => crypto.randomUUID(), today);

    if (changesDebtPlan) {
      requireDebtPlanCapacity(applied.ledger);
    }

    await this.writeObject(head, applied.ledger, revision);

    return financeReply.parse({ status: 'applied', data: { results: applied.results } });
  }

  async prepareImport(
    head: MembershipHead,
    batch: RuntimeImportBatch,
    readOnly = false,
    expectedOwnerRfc?: string | null,
  ) {
    const snapshot = await this.readPersonalSnapshot();

    if (expectedOwnerRfc !== undefined && expectedOwnerRfc !== (snapshot.ledger.ownerRfc ?? null)) {
      throw new Error('plan_changed');
    }

    const prepared = await prepareVaultImport(snapshot, batch).catch(importAccountReview);

    if (prepared.status !== 'already_applied') {
      return prepared;
    }

    if (!readOnly && prepared.updated !== snapshot.ledger) {
      await this.writeObject(head, prepared.updated, snapshot.revision);
    }

    return { status: 'already_applied' } as const;
  }

  async applyImport(head: MembershipHead, draft: RuntimeImportPlan, digest: string, selections?: ImportSelections) {
    const approvalDigest = await financePlanDigest(draft, selections);

    if (digest !== approvalDigest) {
      throw new Error('plan_changed');
    }

    // Derive the final plan inside the vault from the approved draft and selections.
    const plan = selectImportDecisions(draft, selections);
    const finalPlanDigest = await (selections && Object.keys(selections).length
      ? runtimeImportPlanDigest(plan)
      : digest);
    const { ledger, revision } = await this.readPersonalSnapshot();
    const receipt = ledger.imports.find(({ id }) => id === plan.batch.requestId);

    if (receipt) {
      if (receipt.finalPlanDigest !== finalPlanDigest) {
        throw new Error('import_conflict');
      }

      const updated = await recordImportReplay(ledger, plan.batch, plan.rowOptions);

      if (updated !== ledger) {
        await this.writeObject(head, updated, revision);
      }

      return { status: 'already_applied' };
    }

    if (revision !== plan.baseRevision) {
      throw new Error('plan_changed');
    }

    const updated = await reconcileVaultImport(ledger, plan, finalPlanDigest).catch(importAccountReview);

    if ('status' in updated) {
      return updated;
    }

    const effects = plan.batch.groups.some((_, index) => hasImportEffects(plan, index + 1));

    if (updated === ledger) {
      const batchDigest = await importDigest(plan.batch);
      const replayDigest = await importReplayDigest(batchDigest, plan.rowOptions);
      const receiptOnly = ledgerSchema.parse({
        ...ledger,
        imports: [...ledger.imports, { id: plan.batch.requestId, digest: replayDigest, finalPlanDigest }],
      });

      await this.writeObject(head, receiptOnly, revision);
    } else {
      await this.writeObject(head, updated, revision);
    }

    return { status: effects ? 'applied' : 'already_applied' };
  }

  async writeObject(head: MembershipHead, ledger: unknown, expectedRevision?: number): Promise<void> {
    if (this.storage.household) {
      const saved = await this.readCachedHousehold();

      return writeHousehold({
        storage: this.storage,
        replica: this.replica,
        id: this.id,
        saved,
        ledger,
        expectedRevision,
        enabled: this.householdBlocksEnabled,
        open: (envelope) => openLedgerEnvelope(this.custody, this.signal, envelope),
        publish: (writes, cursor, blocks) => this.writeBatch(head, writes, cursor, blocks),
      });
    }

    const before = await readLedgerUnit(this.storage, this.custody, this.signal, this.id, this.objectId);
    const revision = await this.storage.revision(this.id, this.objectId);

    if (expectedRevision !== undefined && revision !== expectedRevision) {
      throw new Error('sync_conflict');
    }

    const previous = await (before &&
      readPersonalLedgerLayout(before.text, this.storage, this.custody, this.signal, this.id));
    let plan = diffPersonalLedger(previous?.layout, parseLedger(ledger), revision, () => crypto.randomUUID());

    let cursor: number | undefined;

    if (plan.stage.length) {
      const pin = await this.replica.requireWriter();
      const units = await this.storage.snapshot(this.id, pin);

      const reused = await reuseStagedPersonalLedgerBlocks(plan, units, previous?.layout, (envelope) =>
        openLedgerEnvelope(this.custody, this.signal, envelope),
      );

      await this.replica.requireWriter(pin);

      const checked = await this.replica
        .checkWriteCapacity(personalLedgerWriteCapacity(reused))
        .catch((error: unknown) => {
          if (error instanceof VaultHttpError && error.status === 413) {
            throw new LedgerStorageLimit('index');
          }

          throw error;
        });

      plan = reused;
      cursor = checked;
    }

    for (const batch of plan.stage) {
      await this.writeObjects(head, batch, cursor);

      if (cursor !== undefined) {
        cursor += batch.length;
      }
    }

    await this.writeObjects(head, plan.publish, cursor);

    for (const batch of plan.retire) {
      await this.writeObjects(head, batch);
    }
  }

  async writeObjects(
    head: MembershipHead,
    objects: readonly (Omit<SyncObjectWrite, 'expectedRevision'> & { expectedRevision?: number })[],
    cursor?: number,
  ): Promise<void> {
    return this.writeBatch(head, objects, cursor);
  }

  async readPersonalSnapshot(): Promise<ImportSnapshot> {
    const saved = await this.readObject();

    if (saved) {
      return { ledger: parseLedger(saved.value), revision: saved.revision };
    }

    const envelope = await this.storage.unit(this.id, this.objectId);

    if (envelope) {
      throw new Error('ledger_missing');
    }

    return { ledger: emptyLedger(), revision: 0 };
  }

  private async writeBatch(
    head: MembershipHead,
    objects: readonly (Omit<SyncObjectWrite, 'expectedRevision'> & { expectedRevision?: number })[],
    cursor?: number,
    householdBatch = false,
  ): Promise<void> {
    const { storage, custody, signal, id, replica } = this;

    await this.requireNoPendingWrite();

    const pin = await this.replica.requireWriterAt(cursor);

    const writes: SyncObjectWrite[] = [];

    for (const object of objects) {
      const revision = await this.writeRevision(object, householdBatch);

      if (
        object.expectedRevision !== undefined &&
        (revision !== object.expectedRevision || pin.epoch !== head.pin.epoch)
      ) {
        throw new Error('sync_conflict');
      }

      writes.push({ ...object, expectedRevision: revision });
    }

    await this.replica.requireWriter(pin);

    const current = () => signal.throwIfAborted();
    const outbox = { storage, replica, id, signal };
    const writer = { binding: { ...custody.binding, key: head.key }, device: custody.device, vault: custody.vault };
    const value = await prepareLedgerWrite(writer, pin, current, writes, householdBatch);

    await publishLedgerWrite(outbox, value, current);
  }

  private async writeRevision(object: Pick<SyncObjectWrite, 'objectId' | 'kind' | 'text'>, householdBatch: boolean) {
    if (this.storage.household && !householdBatch) {
      const saved = await this.readCachedHousehold();
      const revision = legacyHouseholdWriteRevision(saved?.revision, saved?.value, object);

      if (revision !== undefined) {
        return revision;
      }
    }

    return this.storage.revision(this.id, object.objectId);
  }

  private readCachedHousehold() {
    return readHouseholdObject(this.custody, this.binding, this.signal, (objectId) =>
      this.storage.unit(this.id, objectId),
    );
  }
}
