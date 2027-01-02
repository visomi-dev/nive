import { VaultError, syncBatchPushTimeoutMs, syncWatchBody } from '@visomi-stack/shared-db';
import { signSyncRequest } from '@visomi-stack/web-frontend-db';
import { type z } from 'zod';

import type { AccountCredentials } from './account-credential';
import { financeInput } from './finance-errors';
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
import type { ReportedNotice } from './vault-outbox';
import { VaultLedger } from './vault-ledger';
import { vaultLedgerSession, type VaultLedgerSession } from './vault-ledger-session';
import { runVaultRuntimeCommand, retentionIntent } from './vault-command';
import { VaultChanges, type ChangeIntent } from './vault-changes';
import { discardRetainedChange, readPendingBatchStatus, runRetainedChange } from './vault-change-review';
import { initialKey } from './vault-membership';
import {
  defaultUnlockIdle,
  isHouseholdLedgerCommand,
  type HouseholdLedgerCommand,
  maxUnlockDuration,
  localVaultLockState,
  reportsVaultRevocation,
  revokedVaultReply,
  vaultCommand,
  type Approve,
  type Notice,
} from './vault-protocol';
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
      onBatchNotices?: (notices: readonly ReportedNotice[]) => void;
    } = {},
  ) {
    const value = financeInput(vaultCommand, input);

    if (value.kind === 'acknowledge-batch-notices') {
      signal.throwIfAborted();

      return this.storage.acknowledgeBatchNotices(value.ids).then(() => ({ status: 'acknowledged' }));
    }

    if (value.kind === 'batch-notice-details') {
      signal.throwIfAborted();

      const current = this.storage.batchNotices.filter(({ id }) => value.ids.includes(id));
      const notices = await new VaultChanges(this.storage, this.custody).describeNotices(current);

      return { status: 'notice_details', notices };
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
        if (value.kind === 'vault-status' && !this.custody) {
          return { status: localVaultLockState(this.storage), ...this.pinWrapping() };
        }

        if (value.kind === 'changes-list' || value.kind === 'pending-batch-status') {
          return value.kind === 'changes-list'
            ? new VaultChanges(this.storage, this.custody).list()
            : readPendingBatchStatus(this.storage, this.custody);
        }

        if (isHouseholdLedgerCommand(value)) {
          return this.runHouseholdLedger(value, lifetime, options.approve);
        }

        if (value.kind === 'changes-discard') {
          return discardRetainedChange(value.id, this.storage, this.custody, lifetime, options.approve);
        }

        const api = await VaultHttp.open(this.credentials, this.origin, lifetime);

        if ('pin' in value) {
          return this.usePin(value, { api, signal: lifetime, confirmSaved, notify, target: options.target });
        }

        if (value.kind === 'check-init') {
          await initialKey(api, this.storage, lifetime);

          return { status: 'available' };
        }

        const session = (intent?: ChangeIntent) => this.ledgerSession(api, lifetime, intent);

        if (value.kind === 'changes-reapply') {
          return runRetainedChange(value, session, this.household, options.approve);
        }

        if (value.kind === 'share-household' && !this.household) {
          return runHouseholdShare(value.share, session(), options.householdAgent, options.approve);
        }

        return runVaultRuntimeCommand(
          value,
          session(retentionIntent(value)),
          this.household,
          this.pinWrapping(),
          options.approve,
        );
      });

      return result;
    } catch (error) {
      if (
        value.kind !== 'changes-list' &&
        value.kind !== 'changes-discard' &&
        reportsVaultRevocation(value.kind, this.storage.revoked, this.household)
      ) {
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

  private async runHouseholdLedger(
    value: Extract<z.output<typeof vaultCommand>, HouseholdLedgerCommand>,
    signal: AbortSignal,
    approve?: Approve,
  ) {
    if (!this.household || !this.custody) {
      throw new Error(this.household ? localVaultLockState(this.storage) : 'invalid');
    }

    const api = await VaultHttp.open(this.credentials, this.origin, signal);
    const session = this.ledgerSession(api, signal, retentionIntent(value));

    return runVaultRuntimeCommand(value, session, true, undefined, approve);
  }

  private ledgerSession(api: VaultHttp, signal: AbortSignal, intent?: ChangeIntent) {
    const custody = this.requireCustody(api);

    return vaultLedgerSession(this.storage, api, custody, signal, {
      intent,
      refresh: async (lifetime) => {
        const membership = await refreshVaultMembership(api, custody, this.storage, this.household, lifetime);

        this.touch();

        return membership;
      },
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
