import {
  applyBootstrap,
  emptyLedger,
  LedgerStorageLimit,
  personalLedgerWriteCapacity,
  reuseStagedPersonalLedgerBlocks,
  diffPersonalLedger,
  parseLedger,
  personalLedgerObjectId,
  requirePersonalMerchantWrite,
  type BootstrapPlan,
  type ChangePlan,
  type Ledger,
} from '@nive/finance';
import { householdLedgerObjectId } from '@nive/household';
import { type MembershipHead, type SyncStateMembership, type WrappingContext } from '@visomi-stack/shared-db';
import { type SyncObjectWrite, replicaId, type PendingWrite, type SyncReplica } from '@visomi-stack/web-frontend-db';

import { financeReply, type FinanceQuery } from './finance-protocol';
import { type ImportSelections, type RuntimeImportBatch, type RuntimeImportPlan } from './import-plan';
import { changeIds, retainBatches } from './vault-change-details';
import { VaultChanges, type ChangeIntent } from './vault-changes';
import type { RuntimeCustody } from './vault-custody';
import { writeFinanceChange } from './vault-finance-write';
import {
  openLedgerEnvelope,
  prepareLedgerWrite,
  readHouseholdObject,
  readLedgerUnit,
  readPersonalLedgerLayout,
} from './vault-ledger-objects';
import { writeHousehold, legacyHouseholdWriteRevision, pendingAddsFirstAccount } from './vault-household-writes';
import { queryPersonal } from './vault-ledger-queries';
import { VaultHttpError, type VaultHttp } from './vault-http';
import { runtimeVaultReplica } from './vault-replica-transport';
import type { ImportSnapshot } from './vault-import';
import { applyLedgerImport, prepareLedgerImport } from './vault-ledger-import';
import {
  acknowledgePending,
  finishLedgerCleanup,
  publishLedgerWrite,
  PendingWriteQuotaError,
  reconcilePendingWrite,
  requireNoPendingBatch,
} from './vault-outbox';
import type { FileVaultStorage } from './vault-storage';
import type { Approve } from './vault-protocol';

export class VaultLedger {
  private readonly replica: SyncReplica;
  private readonly id: string;
  private readonly objectId: string;
  private readonly binding: WrappingContext;
  private readonly householdBlocksEnabled: boolean;
  private readonly householdAccountsEnabled: boolean;
  private readonly signal: AbortSignal;
  private readonly intent?: ChangeIntent;

  readonly changes: VaultChanges;

  constructor(
    private readonly storage: FileVaultStorage,
    private readonly custody: RuntimeCustody,
    membership: SyncStateMembership & { roster?: { householdBlocks?: boolean; householdAccounts?: true } },
    api: VaultHttp,
    options: AbortSignal | { signal: AbortSignal; intent?: ChangeIntent },
  ) {
    const { signal, intent } = options instanceof AbortSignal ? { signal: options, intent: undefined } : options;

    this.signal = signal;
    this.intent = intent;
    const { head } = membership;
    const { key } = head;
    const binding = { ...custody.binding, key };

    this.changes = new VaultChanges(storage, custody);
    storage.onBatchSettled = (operationId, outcome) => this.changes.settle(operationId, outcome);
    this.binding = binding;
    this.householdBlocksEnabled = storage.household && membership.roster?.householdBlocks === true;
    this.householdAccountsEnabled = membership.roster?.householdAccounts === true;
    this.objectId = storage.household ? householdLedgerObjectId : personalLedgerObjectId;
    this.id = replicaId(binding.ownerId, key, key.scope);
    custody.vault.writer.begin(binding);
    this.replica = runtimeVaultReplica({ id: this.id, storage, custody, binding, membership, api, signal });
  }

  async sync(allowQuotaRejection = false, reviewOnly = false): Promise<void> {
    this.signal.throwIfAborted();

    const { storage, replica, id, signal } = this;

    await replica.pull(true);

    await this.changes.recover(id);

    const pending = await storage.pending(id);

    if (!pending) {
      return;
    }

    const canResume = await this.canResumeBatch(pending);

    if (!canResume) {
      return;
    }

    try {
      await reconcilePendingWrite({ storage, replica, id, signal }, pending, !reviewOnly);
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

  async discardPendingBatch(expectedOperationId?: string) {
    const { storage, replica, id, signal } = this;
    const pending = await storage.pending(id);

    if (expectedOperationId !== undefined && pending?.operationId !== expectedOperationId) {
      return { status: 'pending_batch_changed' };
    }

    if (!pending) {
      return { status: 'no_pending_batch' };
    }

    await replica.pull(true);

    signal.throwIfAborted();

    const saved = await acknowledgePending(storage, id, pending.operationId);

    if (saved) {
      return { status: 'pending_batch_saved' };
    }

    const retained = await this.changes.tracks(pending.operationId);

    if (retained) {
      throw new Error('kept_change_pending');
    }

    // Storage matches this operation ID again in the same mutation that removes the entry.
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
    const ids = changeIds(this.intent?.generatedIds);
    const updated = await applyBootstrap(ledger, plan, digest, ids.next);

    if (updated === ledger) {
      return 'already_applied';
    }

    if (this.intent) {
      await this.writeObject(head, updated, revision, ids.used);
    } else {
      await this.writeObject(head, updated, revision);
    }

    return 'applied';
  }

  async query(query: FinanceQuery) {
    const { ledger } = await this.readPersonalSnapshot();

    return query.query === 'import-profile'
      ? financeReply.parse({ status: 'import_profile', ownerRfc: ledger.ownerRfc ?? null })
      : queryPersonal(ledger, query);
  }

  async change(head: MembershipHead, plan: ChangePlan, approval?: string | Approve, requireApproval = false) {
    const snapshot = await this.readPersonalSnapshot();

    const ids = changeIds(this.intent?.generatedIds);

    return writeFinanceChange(snapshot, plan, {
      approval,
      newId: ids.next,
      requireApproval,
      signal: this.signal,
      write: (ledger, revision) =>
        this.intent ? this.writeObject(head, ledger, revision, ids.used) : this.writeObject(head, ledger, revision),
    });
  }

  prepareImport(
    head: MembershipHead,
    batch: RuntimeImportBatch,
    readOnly = false,
    expectedOwnerRfc?: string | null,
    rejectRecordedCfdi = false,
  ) {
    return prepareLedgerImport(this, head, batch, { readOnly, expectedOwnerRfc, rejectRecordedCfdi });
  }

  applyImport(head: MembershipHead, plan: RuntimeImportPlan, digest: string, selections?: ImportSelections) {
    const original = this.intent?.command;

    return applyLedgerImport(this, head, plan, digest, {
      selections,
      original: original?.kind === 'apply-plan' && 'batch' in original.plan ? original.plan : undefined,
    });
  }

  async writeObject(
    head: MembershipHead,
    ledger: unknown,
    expectedRevision?: number,
    generatedIds: string[] = [],
  ): Promise<void> {
    if (this.storage.household) {
      const saved = await this.readCachedHousehold();

      const link = retainBatches(this.changes, this.intent, {
        ledger,
        before: saved?.value,
        generatedIds,
        root: this.objectId,
        currency: saved?.value.currency,
      });

      return writeHousehold({
        storage: this.storage,
        replica: this.replica,
        id: this.id,
        saved,
        ledger,
        expectedRevision,
        enabled: this.householdBlocksEnabled,
        publishedIntent: Boolean(this.intent),
        open: (envelope) => openLedgerEnvelope(this.custody, this.signal, envelope),
        publish: (writes, cursor, blocks, phase) =>
          this.writeBatch(
            head,
            writes,
            cursor,
            blocks,
            phase === 'retire' ? undefined : (pending) => link(pending, phase === 'publish'),
          ),
      });
    }

    const { previous, revision } = await this.personalWriteBase(expectedRevision);
    const after = parseLedger(ledger);

    requirePersonalMerchantWrite(previous?.ledger, after);
    let plan = diffPersonalLedger(previous?.layout, after, revision, () => crypto.randomUUID());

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

    const link = retainBatches(this.changes, this.intent, {
      ledger,
      before: previous?.ledger,
      generatedIds,
      root: this.objectId,
      accounts: after.accounts,
    });

    for (const batch of plan.stage) {
      await this.writeBatch(head, batch, cursor, false, (pending) => link(pending, false));

      if (cursor !== undefined) {
        cursor += batch.length;
      }
    }

    await this.writeBatch(head, plan.publish, cursor, false, (pending) => link(pending, true));

    await finishLedgerCleanup(async () => {
      for (const batch of plan.retire) {
        await this.writeObjects(head, batch);
      }
    }, Boolean(this.intent));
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

  private async personalWriteBase(expectedRevision?: number) {
    const before = await readLedgerUnit(this.storage, this.custody, this.signal, this.id, this.objectId);
    const revision = await this.storage.revision(this.id, this.objectId);

    if (expectedRevision !== undefined && revision !== expectedRevision) {
      throw new Error('sync_conflict');
    }

    const previous = await (before &&
      readPersonalLedgerLayout(before.text, this.storage, this.custody, this.signal, this.id));

    return { previous, revision };
  }

  private async canResumeBatch(pending: PendingWrite) {
    const { storage, id, signal } = this;
    const saved = await (storage.household ? this.readCachedHousehold() : undefined);

    if (storage.household && (pending.householdBlocks ? !this.householdBlocksEnabled : saved?.value.version === 3)) {
      await acknowledgePending(storage, id, pending.operationId);

      return false;
    }

    // A retry of an approved write must still respect the current roster before publishing the first account.
    if (storage.household && !this.householdAccountsEnabled) {
      const blocked = await pendingAddsFirstAccount(pending, saved, (envelope) =>
        openLedgerEnvelope(this.custody, signal, envelope),
      );

      if (blocked) {
        return false;
      }
    }

    return true;
  }

  private async writeBatch(
    head: MembershipHead,
    objects: readonly (Omit<SyncObjectWrite, 'expectedRevision'> & { expectedRevision?: number })[],
    cursor?: number,
    householdBatch = false,
    beforeEnqueue?: (value: Parameters<typeof publishLedgerWrite>[1]) => Promise<void>,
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

    await beforeEnqueue?.(value);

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
