import {
  accountBalances,
  accountSavings,
  applyBootstrap,
  applyChangePlan,
  budgetPeriodContaining,
  budgetViewForPeriod,
  carryoverExplanation,
  changePlanDigest,
  changePlanSummary,
  classifyFinanceChange,
  dailySummary,
  hasImportEffects,
  importDigest,
  importReplayDigest,
  isSavingsDestination,
  listGoals,
  listMovements,
  localCalendarDate,
  previousFinanceWrite,
  previousValuationMinor,
  proposeCarryovers,
  proposeGoalContributions,
  recordImportReplay,
  shoppingListsView,
  shoppingSuggestions,
  summarize,
  emptyLedger,
  ledgerSchema,
  parseLedger,
  personalLedgerObjectId,
  type BootstrapPlan,
  type ChangePlan,
  type Ledger,
} from '@nive/finance';
import { householdLedgerObjectId } from '@nive/household/access';
import {
  syncPageSchema,
  syncProtocol,
  syncPushReceiptSchema,
  syncWriteMembers,
  type DataContext,
  syncReadBody,
  syncStateBody,
  VaultError,
  type MembershipHead,
  type SyncStateMembership,
} from '@visomi-stack/shared-db';
import {
  membershipCrypto,
  prepareSyncWrites,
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
import { previewDebtPlan, queryDebt, requireDebtPlanCapacity } from './vault-debt-plan';
import { vaultPath, VaultHttpError, type VaultHttp } from './vault-http';
import { prepareVaultImport, reconcileVaultImport, type ImportSnapshot } from './vault-import';
import type { FileVaultStorage } from './vault-storage';

export class VaultLedger {
  private readonly replica: SyncReplica;
  private readonly id: string;
  private readonly objectId: string;

  constructor(
    private readonly storage: FileVaultStorage,
    private readonly custody: RuntimeCustody,
    membership: SyncStateMembership,
    api: VaultHttp,
    private readonly signal: AbortSignal,
  ) {
    const { head } = membership;
    const { key } = head;
    const binding = { ...custody.binding, key };
    const path = vaultPath(key);
    const current = () => signal.throwIfAborted();

    this.objectId = storage.household ? householdLedgerObjectId : personalLedgerObjectId;
    this.id = replicaId(binding.ownerId, key, key.scope);
    custody.vault.writer.begin(binding);
    this.replica = new SyncReplica(this.id, key, key.scope, {
      store: storage,
      digest: webCryptoDigest(crypto),
      minimumEpoch: head.pin.epoch,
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
        pull: async (position, lifetime) => {
          const body = {
            protocols: syncProtocol.supported,
            head: position,
            limit: 100,
            writerState: true as const,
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
        push: async (value, lifetime) => {
          const requestSignal = AbortSignal.any([signal, lifetime]);

          if (value.protocol === 1) {
            return api.request(`${path}/sync/push`, requestSignal, value);
          }

          const response = await api.request(`${path}/sync/push`, requestSignal, { ...value, protocols: [2] });
          const receipt = syncPushReceiptSchema.safeParse(response);

          if (!receipt.success || receipt.data.protocol !== 2) {
            throw new VaultError('unsupported-version');
          }

          return receipt.data;
        },
      },
    });
  }

  async sync(): Promise<void> {
    this.signal.throwIfAborted();

    await this.replica.pull(true);

    const pending = await this.storage.pending(this.id);

    if (pending) {
      await this.reconcilePending(pending.operationId);
    }
  }

  async read(): Promise<Ledger | undefined> {
    const saved = await this.readObject();

    return saved && parseLedger(saved.value);
  }

  async readObject(): Promise<{ revision: number; value: unknown } | undefined> {
    await this.sync();

    const envelope = await this.storage.unit(this.id, this.objectId);

    if (!envelope || envelope.context.kind === 'tombstone') {
      return undefined;
    }

    const bytes = await this.custody.vault.decrypt(envelope.context, envelope);

    try {
      this.signal.throwIfAborted();

      return {
        revision: envelope.context.revision,
        value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown,
      };
    } finally {
      bytes.fill(0);
    }
  }

  async initialize(head: MembershipHead): Promise<void> {
    await this.read();

    const current = await this.storage.unit(this.id, personalLedgerObjectId);

    if (!current) {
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
      : this.queryPersonal(ledger, query);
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

    const prepared = await prepareVaultImport(snapshot, batch);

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
      if (receipt.finalPlanDigest !== undefined || receipt.rowOutcomes) {
        if (receipt.finalPlanDigest !== finalPlanDigest) {
          throw new Error('import_conflict');
        }
      } else {
        const batchDigest = await importDigest(plan.batch);
        const replayDigest = await importReplayDigest(batchDigest, plan.rowOptions);

        if (receipt.digest !== batchDigest && receipt.digest !== replayDigest) {
          throw new Error('import_conflict');
        }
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

    const updated = await reconcileVaultImport(ledger, plan, finalPlanDigest);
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
    const value = this.objectId === personalLedgerObjectId ? parseLedger(ledger) : ledger;

    return this.writeObjects(head, [{ objectId: this.objectId, text: JSON.stringify(value), expectedRevision }]);
  }

  async writeObjects(
    head: MembershipHead,
    objects: readonly (Omit<SyncObjectWrite, 'expectedRevision'> & { expectedRevision?: number })[],
  ): Promise<void> {
    const { storage, custody, signal, id } = this;
    const pin = await this.replica.requireWriter();
    const writes: SyncObjectWrite[] = [];

    for (const object of objects) {
      const revision = await storage.revision(id, object.objectId);

      if (
        object.expectedRevision !== undefined &&
        (revision !== object.expectedRevision || pin.epoch !== head.pin.epoch)
      ) {
        throw new Error('sync_conflict');
      }

      writes.push({ ...object, expectedRevision: revision });
    }

    await this.replica.requireWriter(pin);

    const binding = { ...custody.binding, key: head.key };
    const current = () => signal.throwIfAborted();
    const seal = async (context: DataContext, text: string) => {
      const plaintext = new TextEncoder().encode(text);

      try {
        const envelope = await custody.vault.encrypt(context, plaintext);

        return envelope;
      } finally {
        plaintext.fill(0);
      }
    };

    try {
      const value = await prepareSyncWrites({ crypto, binding, custody: custody.device, pin, current }, writes, seal);

      await this.replica.enqueue(value, current);

      await this.replica.flush(true);
    } catch (error) {
      if (
        error instanceof VaultHttpError &&
        error.status === 409 &&
        error.code !== 'nonce_budget_exhausted' &&
        (!storage.household || error.code === 'revision_conflict' || error.code === 'sync_conflict')
      ) {
        throw new Error('sync_conflict', { cause: error });
      }

      throw error;
    }
  }

  private async queryPersonal(ledger: Ledger, query: Exclude<FinanceQuery, { query: 'import-profile' }>) {
    switch (query.query) {
      case 'accounts': {
        const balances = accountBalances(ledger, query.asOf);

        return financeReply.parse({
          status: 'ok',
          data: {
            accounts: ledger.accounts.map((account, index) => ({
              ...account,
              balanceMinor: balances[index].balanceMinor,
              ...(isSavingsDestination(account.profile) && { savings: accountSavings(ledger, account.id, query.asOf) }),
            })),
          },
        });
      }
      case 'debts':
      case 'debt-plan':
      case 'debt-plan-cancellation':
        return queryDebt(ledger, query);
      case 'goals':
      case 'goal-contributions':
        return this.queryGoals(ledger, query);
      case 'transactions':
        return financeReply.parse({
          status: 'ok',
          data: {
            transactions: listMovements(ledger, query.filters).map(({ sources: _sources, ...record }) => record),
          },
        });
      case 'budgets':
        return this.queryBudgets(ledger, query);
      case 'carryovers': {
        const proposals = await proposeCarryovers(ledger, localCalendarDate(new Date()));
        const plan = proposals.length
          ? {
              requestId: crypto.randomUUID(),
              operations: proposals.map((proposal) => ({ kind: 'apply_carryover', proposal })),
            }
          : null;

        return financeReply.parse({
          status: 'ok',
          data: { proposals: proposals.map((line) => ({ ...line, explanation: carryoverExplanation(line) })), plan },
        });
      }
      case 'summary':
        return financeReply.parse({
          status: 'ok',
          data: { summary: summarize(ledger, query.month ?? localCalendarDate(new Date()).slice(0, 7)) },
        });
      case 'daily-summary': {
        const summary = await dailySummary(ledger, localCalendarDate(new Date()));

        return financeReply.parse({
          status: 'ok',
          data: { dailySummary: summary },
        });
      }
      case 'shopping':
        return financeReply.parse({
          status: 'ok',
          data: {
            shoppingLists: shoppingListsView(ledger, localCalendarDate(new Date())),
            suggestions: shoppingSuggestions(ledger, query.prefix),
          },
        });
    }
  }

  private async queryGoals(ledger: Ledger, query: Extract<FinanceQuery, { query: 'goals' | 'goal-contributions' }>) {
    const today = localCalendarDate();

    if (query.query === 'goals') {
      const asOf = query.asOf ?? today;

      return financeReply.parse({ status: 'ok', data: { asOf, goals: listGoals(ledger, asOf, query.currency) } });
    }

    const { query: _kind, ...goalTerms } = query;
    const { estimate, proposal } = await proposeGoalContributions(ledger, goalTerms, today);
    const plan = proposal
      ? { requestId: crypto.randomUUID(), operations: [{ kind: 'approve_goal_contributions', proposal }] }
      : null;

    return financeReply.parse({ status: 'ok', data: { goalTerms, estimate, plan } });
  }

  private queryBudgets(ledger: Ledger, query: Extract<FinanceQuery, { query: 'budgets' }>) {
    const today = localCalendarDate();
    const date = query.month ? `${query.month}-01` : (query.date ?? today);
    const period = budgetPeriodContaining(query.periodKind ?? 'monthly', date);

    return financeReply.parse({ status: 'ok', data: budgetViewForPeriod(ledger, period, today) });
  }

  private async readPersonalSnapshot(): Promise<ImportSnapshot> {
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

  private async reconcilePending(operationId: string) {
    try {
      await this.storage.acknowledged(this.id, operationId);

      return;
    } catch (error) {
      if (!(error instanceof VaultError) || error.code !== 'revision-conflict') {
        throw error;
      }
    }

    const [pending, pin] = await Promise.all([this.storage.pending(this.id), this.storage.pin(this.id)]);

    if (!pending) {
      return;
    }

    const needsRebase = await this.storage.requiresRebase(this.id, operationId);

    if (needsRebase) {
      throw new Error('sync_conflict');
    }

    if (
      pin.cursor === pending.head.cursor &&
      pin.epoch === pending.authorization.epoch &&
      pin.generation === syncWriteMembers(pending)[0].envelope.context.key.generation
    ) {
      try {
        await this.replica.flush(true);

        return;
      } catch (error) {
        if (!(error instanceof VaultHttpError) || error.code !== 'operation_expired') {
          throw error;
        }
      }
    }

    if (pending.protocol === 2) {
      throw new Error('sync_conflict');
    }

    // The stream moved or the receipt expired. A new ledger write needs a fresh review.
    await this.replica.resolve(operationId, null);
  }
}
