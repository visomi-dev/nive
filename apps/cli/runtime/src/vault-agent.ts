import { VaultError, syncBatchPushTimeoutMs, syncWatchBody } from '@visomi-stack/shared-db';
import { signSyncRequest } from '@visomi-stack/web-frontend-db';
import { type z } from 'zod';

import { runMerchantLedger } from './merchant-ledger';
import type { AccountCredentials } from './account-credential';
import { financeInput } from './finance-errors';
import { readHouseholdSession, runHouseholdLedger } from './household-ledger';
import { runHouseholdProfile } from './household-profile';
import { runHouseholdShare } from './household-share';
import { RuntimeCustody } from './vault-custody';
import {
  finishVaultEnrollment,
  initializeVault,
  joinVault,
  refreshVaultMembership,
  requireVaultEnrollment,
} from './vault-enrollment';
import { rollbackVaultDenial, signedOut, VaultHttp, VaultHttpError, type Target } from './vault-http';
import type { RuntimeKeychain } from './vault-keychain';
import type { BatchNotice } from './vault-outbox';
import { VaultLedger } from './vault-ledger';
import {
  applyReviewedVaultPlan,
  runFinanceLedgerCommand,
  vaultLedgerSession,
  type VaultLedgerSession,
} from './vault-ledger-session';
import { approvePairing, initialKey } from './vault-membership';
import { requestPaymentReminder, runPaymentReminder } from './vault-payment-reminders';
import {
  defaultUnlockIdle,
  maxUnlockDuration,
  isHouseholdLedgerCommand,
  localVaultLockState,
  reportsVaultRevocation,
  revokedVaultReply,
  vaultCommand,
  type Approve,
  type Notice,
  type HouseholdLedgerCommand,
} from './vault-protocol';
import { readVaultSpaceStatus, spaceReadBudgetMs } from './vault-space-status';
import type { Enrollment, FileVaultStorage } from './vault-storage';

export class VaultAgent {
  private custody?: RuntimeCustody;
  private opening?: RuntimeCustody;
  private idle = defaultUnlockIdle;
  private timeout?: NodeJS.Timeout;
  private unlockDeadline?: NodeJS.Timeout;
  private operation?: AbortController;
  private reconciliation?: Promise<void>;
  private stopWatching?: () => void;

  constructor(
    private readonly credentials: AccountCredentials,
    private readonly origin: string,
    private readonly storage: FileVaultStorage,
    private readonly household = false,
    private readonly keychain?: RuntimeKeychain,
  ) {}

  lock(): void {
    clearTimeout(this.timeout);
    clearTimeout(this.unlockDeadline);
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.operation?.abort();
    this.custody?.close();
    this.custody = undefined;
    this.opening?.close();
  }

  waitForReconciliation() {
    return this.reconciliation;
  }

  get enrolledKey() {
    return this.storage.enrollment?.binding.key;
  }

  async invoke(
    input: unknown,
    notify: (value: Notice) => void,
    confirmSaved: (signal: AbortSignal, passphrase: string) => Promise<void>,
    signal: AbortSignal,
    options: {
      approve?: Approve;
      target?: Target;
      householdAgent?: (scopeId: string) => Promise<VaultAgent>;
      onBatchNotices?: (notices: readonly BatchNotice[]) => void;
    } = {},
  ) {
    const value = financeInput(vaultCommand, input);

    if (value.kind === 'acknowledge-batch-notices') {
      signal.throwIfAborted();

      return this.storage.acknowledgeBatchNotices(value.ids).then(() => ({ status: 'acknowledged' }));
    }

    if (value.kind === 'lock') {
      this.lock();

      return { status: 'locked' };
    }

    if (!this.household && reportsVaultRevocation(value.kind, this.storage.revoked)) {
      options.onBatchNotices?.(this.storage.batchNotices);

      return revokedVaultReply(value.kind);
    }

    try {
      const result = await this.withOperation(signal, async (lifetime) => {
        if (value.kind === 'vault-status') {
          if (!this.custody) {
            return { status: localVaultLockState(this.storage), ...this.pinWrapping() };
          }

          if (value.space === 'only') {
            const budget = AbortSignal.any([lifetime, AbortSignal.timeout(spaceReadBudgetMs)]);
            const fields = await this.spaceStatus(budget);

            return { status: 'unlocked', ...fields };
          }
        } else if (value.kind === 'pending-batch-status') {
          if (this.custody?.vault.state !== 'ready') {
            throw new Error(localVaultLockState(this.storage));
          }

          const operationId = this.storage.pendingOperationId;

          return operationId ? { status: 'pending_batch', operationId } : { status: 'no_pending_batch' };
        }

        if (this.household && (value.kind === 'merchant-read' || value.kind === 'merchant-write')) {
          const api = await VaultHttp.open(this.credentials, this.origin, lifetime);
          const snapshot = await readHouseholdSession(this.ledgerSession(api, lifetime));

          return runMerchantLedger(
            value,
            {
              ledger: snapshot.ledger,
              revision: snapshot.revision,
              save: async (updated) => {
                if ('expenses' in updated) {
                  await snapshot.save(updated);
                }
              },
            },
            lifetime,
            options.approve,
          );
        }

        if (isHouseholdLedgerCommand(value)) {
          return this.runHouseholdLedger(value, lifetime, options.approve);
        }

        const api = await VaultHttp.open(this.credentials, this.origin, lifetime);

        if (value.kind === 'share-household' && !this.household) {
          return runHouseholdShare(
            value.share,
            this.ledgerSession(api, lifetime),
            options.householdAgent,
            options.approve,
          );
        }

        return 'pin' in value
          ? this.usePin(value, { api, signal: lifetime, confirmSaved, notify, target: options.target })
          : this.runCommand(value, api, lifetime, options.approve);
      });

      return result;
    } catch (error) {
      if (reportsVaultRevocation(value.kind, this.storage.revoked, this.household)) {
        return revokedVaultReply(value.kind, error);
      }

      throw error;
    } finally {
      options.onBatchNotices?.(this.storage.batchNotices);
    }
  }

  withHouseholdShare<T>(api: VaultHttp, signal: AbortSignal, run: (session: VaultLedgerSession) => Promise<T>) {
    return this.withOperation(signal, (lifetime) => {
      if (this.household && this.custody && !this.storage.revoked) {
        return run(this.ledgerSession(api, lifetime));
      }

      const status = this.household ? localVaultLockState(this.storage) : 'invalid';

      throw new Error(status === 'locked' || status === 'not_enrolled' ? `household_${status}` : status);
    });
  }

  private async withOperation<T>(signal: AbortSignal, run: (lifetime: AbortSignal) => Promise<T>): Promise<T> {
    if (this.operation) {
      throw new Error('busy');
    }

    this.operation = new AbortController();
    const lifetime = AbortSignal.any([signal, this.operation.signal]);

    try {
      // Finish the in-flight refresh while reserving the next operation for this command.
      await this.reconciliation;

      lifetime.throwIfAborted();

      const result = await run(lifetime);

      return result;
    } catch (error) {
      const failure = await this.lockForFailure(error);

      throw failure;
    } finally {
      this.opening = undefined;
      this.operation = undefined;
    }
  }

  private async usePin(
    value: Extract<z.output<typeof vaultCommand>, { pin: string }>,
    {
      api,
      signal,
      confirmSaved,
      notify,
      target,
    }: {
      api: VaultHttp;
      signal: AbortSignal;
      confirmSaved: (signal: AbortSignal, passphrase: string) => Promise<void>;
      notify: (value: Notice) => void;
      target?: Target;
    },
  ) {
    const password = new TextEncoder().encode(value.pin);

    value.pin = '';

    const provision = {
      api,
      storage: this.storage,
      household: this.household,
      signal,
      openCustody: (binding: Enrollment['binding']) => this.openCustody(binding, password, signal, true),
      activate: (custody: RuntimeCustody, epoch: number) =>
        this.activate(api, custody, epoch, defaultUnlockIdle, signal),
    };

    try {
      switch (value.kind) {
        case 'init':
          await initializeVault(provision, confirmSaved);

          return { status: 'initialized', ...this.pinWrapping() };
        case 'join':
          await joinVault(provision, notify, target);

          return { status: 'joined', ...this.pinWrapping() };
        case 'unlock':
          await this.unlock(api, password, value.milliseconds, signal);

          return { status: 'unlocked', ...this.pinWrapping() };
      }
    } finally {
      password.fill(0);
    }
  }

  private async runCommand(
    value: z.output<typeof vaultCommand>,
    api: VaultHttp,
    signal: AbortSignal,
    approve?: Approve,
  ) {
    if (value.kind === 'check-init') {
      await initialKey(api, this.storage, signal);

      return { status: 'available' };
    }

    const session = this.ledgerSession(api, signal);

    if (value.kind === 'bootstrap' || value.kind === 'apply-plan') {
      return applyReviewedVaultPlan(value, session, approve);
    }

    const { membership, replica: ledger } = await session.load();
    const { head, roster } = membership;

    if (value.kind === 'discard-pending-batch') {
      return ledger.discardPendingBatch(value.expectedOperationId);
    }

    if (value.kind === 'vault-status') {
      const space =
        value.space === 'include'
          ? this.spaceStatus(AbortSignal.any([signal, AbortSignal.timeout(spaceReadBudgetMs)]), api)
          : undefined;
      const [counts, fields] = await Promise.all([
        this.household ? ledger.readHousehold().then(() => undefined) : ledger.counts(),
        space,
      ]);

      return { status: 'unlocked', ...this.pinWrapping(), ...counts, ...fields };
    }

    if (value.kind === 'pair') {
      await approvePairing(api, session.custody, { roster, head, id: value.requestId, code: value.code }, signal);

      return { status: 'paired' };
    }

    if (value.kind === 'merchant-read' || value.kind === 'merchant-write') {
      const snapshot = await ledger.readPersonalSnapshot();

      return runMerchantLedger(
        value,
        {
          ...snapshot,
          save: (updated) => ledger.writeObject(head, updated, snapshot.revision),
        },
        signal,
        approve,
      );
    }

    if (value.kind === 'finance-read' || value.kind === 'finance-write' || value.kind === 'prepare-import') {
      return runFinanceLedgerCommand(value, ledger, head);
    }

    if (value.kind === 'payment-reminders') {
      const saved = await ledger.read();

      return runPaymentReminder(value.command, saved, requestPaymentReminder(api, session.custody, head, signal));
    }

    throw new Error('invalid');
  }

  private async spaceStatus(signal: AbortSignal, openApi?: VaultHttp) {
    const custody = this.custody;

    if (!custody) {
      return {};
    }

    try {
      const api = await (openApi ?? VaultHttp.open(this.credentials, this.origin, signal));
      const enrollment = requireVaultEnrollment(api, this.storage);

      return readVaultSpaceStatus(api, custody, enrollment, signal);
    } catch {
      return {};
    }
  }

  private async runHouseholdLedger(value: HouseholdLedgerCommand, signal: AbortSignal, approve?: Approve) {
    if (!this.household || !this.custody) {
      throw new Error(this.household ? localVaultLockState(this.storage) : 'invalid');
    }

    const api = await VaultHttp.open(this.credentials, this.origin, signal);
    const session = this.ledgerSession(api, signal);

    if (value.kind === 'household-profile') {
      return runHouseholdProfile(value.profile, session, approve);
    }

    const includeIdentity = value.kind === 'household-read' && value.read.query === 'members';

    return runHouseholdLedger(value, () => readHouseholdSession(session, includeIdentity), signal, approve);
  }

  private ledgerSession(api: VaultHttp, signal: AbortSignal) {
    const custody = this.requireCustody(api);

    return vaultLedgerSession(this.storage, api, custody, signal, async (lifetime) => {
      const membership = await refreshVaultMembership(api, custody, this.storage, this.household, lifetime);

      this.touch();

      return membership;
    });
  }

  private async unlock(api: VaultHttp, pin: Uint8Array, milliseconds: number, signal: AbortSignal) {
    const enrollment = requireVaultEnrollment(api, this.storage);

    clearTimeout(this.timeout);
    clearTimeout(this.unlockDeadline);
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.custody?.close();
    this.custody = undefined;
    const custody = await this.openCustody(enrollment.binding, pin, signal);
    const { binding } = enrollment;

    try {
      if (!enrollment.joining) {
        await custody.vault.unlock(binding);
      }

      if (this.keychain) {
        await custody.protectPin(this.keychain, signal);
      }

      const target = { storage: this.storage, household: this.household };
      const { head, records, roster } = await finishVaultEnrollment(api, custody, enrollment, target, signal);

      // A process can stop after membership reaches the server and before the empty ledger write.
      if (this.household) {
        await new VaultLedger(this.storage, custody, { head, records, roster }, api, signal).readHousehold(true);
      } else if (enrollment.initializing || roster.membership.records[0]?.payload.signer === binding.deviceId) {
        await new VaultLedger(this.storage, custody, { head, records, roster }, api, signal).initialize(head);
      }

      this.activate(api, custody, head.pin.epoch, milliseconds, signal);
    } catch (error) {
      custody.close();

      throw error;
    }
  }

  private async lockForFailure(error: unknown) {
    const enrolled = this.enrolledKey;

    if (enrolled && rollbackVaultDenial(error, enrolled.product)) {
      this.lock();

      return new VaultError('unsupported-version');
    }

    const accessDenied = this.household && error instanceof VaultHttpError && error.code === 'scope_access_denied';
    const corrupt =
      this.custody?.vault.state === 'corrupt' ||
      (this.household && error instanceof VaultError && error.code === 'corrupt');

    if (accessDenied || corrupt || this.storage.revoked || signedOut(error)) {
      this.lock();
    }

    if (accessDenied) {
      await this.storage.reset(true);
    }

    return error;
  }

  private async openCustody(binding: Enrollment['binding'], pin: Uint8Array, signal: AbortSignal, provision = false) {
    const custody = await RuntimeCustody.open(this.storage, binding, pin, signal, this.keychain);

    this.opening = custody;

    await custody.unlockDevice(provision, signal, this.keychain);

    return custody;
  }

  private requireCustody(api: VaultHttp) {
    requireVaultEnrollment(api, this.storage);
    const current = this.custody;

    if (current?.vault.state !== 'ready') {
      throw new VaultError('locked');
    }

    return current;
  }

  private pinWrapping() {
    if (this.storage.enrollment && this.keychain) {
      return { pinWrapping: this.storage.pinWrapping };
    }

    return undefined;
  }

  private activate(api: VaultHttp, custody: RuntimeCustody, epoch: number, milliseconds: number, signal: AbortSignal) {
    signal.throwIfAborted();
    this.custody = custody;
    this.idle = milliseconds;
    this.unlockDeadline = setTimeout(() => this.lock(), maxUnlockDuration);
    this.touch();
    this.watch(api, custody, epoch);
  }

  private touch() {
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => this.lock(), this.idle);
  }

  private watch(api: VaultHttp, custody: RuntimeCustody, epoch: number) {
    this.stopWatching?.();
    const controller = new AbortController();
    const { signal } = controller;
    const binding = requireVaultEnrollment(api, this.storage).binding;
    let timer: NodeJS.Timeout | undefined;
    let socket: Awaited<ReturnType<VaultHttp['socket']>> | undefined;
    const schedule = (delay: number) => {
      if (signal.aborted) {
        return;
      }

      clearTimeout(timer);
      timer = setTimeout(() => {
        if (this.operation || this.reconciliation) {
          schedule(1000);

          return;
        }

        this.reconciliation = reconcile()
          .catch(() => undefined)
          .finally(() => {
            this.reconciliation = undefined;
          });
      }, delay);
    };
    const reconcile = async () => {
      // Allow time for the batch push and the pulls that verify its outcome.
      const deadline = AbortSignal.timeout(syncBatchPushTimeoutMs + 30_000);
      const lifetime = AbortSignal.any([signal, deadline]);

      try {
        const fresh = await VaultHttp.open(this.credentials, this.origin, lifetime);
        const membership = await refreshVaultMembership(fresh, custody, this.storage, this.household, lifetime);
        const { head } = membership;

        if (this.household) {
          await new VaultLedger(this.storage, custody, membership, fresh, lifetime).sync();
        }

        lifetime.throwIfAborted();

        if (head.pin.epoch !== epoch || !socket?.connected) {
          this.watch(fresh, custody, head.pin.epoch);
        }
      } catch (error) {
        if (!deadline.aborted || error !== deadline.reason) {
          await this.lockForFailure(error);
        }
      } finally {
        schedule(socket?.connected ? 30_000 : 5_000);
      }
    };

    this.stopWatching = () => {
      controller.abort();
      clearTimeout(timer);
      socket?.disconnect();
      socket?.removeAllListeners();
    };

    const signer = { crypto, binding, custody: custody.device };

    void signSyncRequest(signer, epoch, syncWatchBody(api.csrf), () => signal.throwIfAborted())
      .then(async (proof) => {
        if (signal.aborted) {
          return;
        }

        const connected = await api.socket('/vault', { proof });

        socket = connected;

        if (signal.aborted) {
          socket.disconnect();

          return;
        }

        socket.on('connect', () => schedule(30_000));
        socket.on('vault:changed', () => schedule(0));
        socket.on('disconnect', () => schedule(0));
        socket.on('connect_error', () => schedule(5000));
        socket.connect();
      })
      .catch(() => undefined);
    schedule(5000);
  }
}
