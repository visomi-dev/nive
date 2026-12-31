import { keyDomainId, vaultLocalKey, VaultError, syncBatchPushTimeoutMs, syncWatchBody } from '@visomi-stack/shared-db';
import { signSyncRequest } from '@visomi-stack/web-frontend-db';
import { type z } from 'zod';

import type { AccountCredentials } from './account-credential';
import { financeInput } from './finance-errors';
import { readHouseholdSession, runHouseholdLedger } from './household-ledger';
import { runHouseholdShare } from './household-share';
import { newBinding, RuntimeCustody } from './vault-custody';
import { signedOut, VaultHttp, VaultHttpError, vaultPath, type Target } from './vault-http';
import type { RuntimeKeychain } from './vault-keychain';
import type { BatchNotice } from './vault-outbox';
import { VaultLedger } from './vault-ledger';
import {
  applyReviewedVaultPlan,
  runFinanceLedgerCommand,
  vaultLedgerSession,
  type VaultLedgerSession,
} from './vault-ledger-session';
import {
  approvePairing,
  awaitPairing,
  installGrants,
  initialKey,
  initialRoster,
  expiredUnapprovedPairing,
  prepareInitialMembership,
  requireInitialRecoveryCopy,
  requestPairing,
  type PairingNotice,
} from './vault-membership';
import {
  defaultUnlockIdle,
  maxUnlockDuration,
  isHouseholdLedgerCommand,
  reportsVaultRevocation,
  revokedVaultReply,
  vaultCommand,
  type Approve,
  type Notice,
  type HouseholdLedgerCommand,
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
        if (value.kind === 'vault-status' && !this.custody) {
          return { status: this.lockedState(), ...this.pinWrapping() };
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

      const status = this.household ? this.lockedState() : 'invalid';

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
      await this.lockForFailure(error);

      throw error;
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

    try {
      switch (value.kind) {
        case 'init':
          await this.init(api, password, confirmSaved, signal);

          return { status: 'initialized', ...this.pinWrapping() };
        case 'join':
          await this.join(api, password, notify, signal, target);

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
      return ledger.discardPendingBatch();
    }

    if (this.household) {
      await ledger.readHousehold();

      return { status: 'unlocked', ...this.pinWrapping() };
    }

    if (value.kind === 'pair') {
      await approvePairing(api, session.custody, { roster, head, id: value.requestId, code: value.code }, signal);

      return { status: 'paired' };
    }

    if (value.kind === 'finance-read' || value.kind === 'finance-write' || value.kind === 'prepare-import') {
      return runFinanceLedgerCommand(value, ledger, head);
    }

    const counts = await ledger.counts();

    return { status: 'unlocked', ...this.pinWrapping(), ...counts };
  }

  private async runHouseholdLedger(value: HouseholdLedgerCommand, signal: AbortSignal, approve?: Approve) {
    if (!this.household || !this.custody) {
      throw new Error(this.household ? this.lockedState() : 'invalid');
    }

    const api = await VaultHttp.open(this.credentials, this.origin, signal);
    const session = this.ledgerSession(api, signal);

    const includeIdentity = value.kind === 'household-read' && value.read.query === 'members';

    return runHouseholdLedger(value, () => readHouseholdSession(session, includeIdentity), signal, approve);
  }

  private ledgerSession(api: VaultHttp, signal: AbortSignal) {
    const custody = this.requireCustody(api);

    return vaultLedgerSession(this.storage, api, custody, signal, async (lifetime) => {
      const membership = await this.refresh(api, custody, lifetime);

      this.touch();

      return membership;
    });
  }

  private async init(
    api: VaultHttp,
    pin: Uint8Array,
    confirm: (signal: AbortSignal, passphrase: string) => Promise<void>,
    signal: AbortSignal,
  ) {
    const key = await initialKey(api, this.storage, signal);
    const pending = this.storage.enrollment?.initializing;

    if (
      pending &&
      Date.parse(
        pending.primary.payload.change.kind === 'bootstrap' ? pending.primary.payload.change.proof.expiresAt : '',
      ) > Date.now()
    ) {
      throw new Error('init_resume');
    }

    await this.storage.reset();

    const binding = newBinding(api, key);
    const custody = await this.openCustody(binding, pin, signal, true);

    try {
      await custody.vault.initialize(binding);

      const staged = await prepareInitialMembership(api, custody, confirm, signal);

      await this.storage.setEnrollment(staged);

      const { head, records, roster } = await this.finishEnrollment(api, custody, staged, signal);

      requireInitialRecoveryCopy(roster, staged.initializing.recoveryCopy.recipient.deviceId);

      await new VaultLedger(this.storage, custody, { head, records, roster }, api, signal).initialize(head);

      this.activate(api, custody, head.pin.epoch, defaultUnlockIdle, signal);
    } catch (error) {
      custody.close();

      if (!this.storage.enrollment) {
        await this.storage.reset();
      }

      throw error;
    }
  }

  private async join(
    api: VaultHttp,
    pin: Uint8Array,
    notify: (value: PairingNotice) => void,
    signal: AbortSignal,
    householdTarget?: Target,
  ) {
    const target = await (householdTarget ?? api.workspace(signal));
    const key = { ...vaultLocalKey(target), generation: 1 };
    const roster = await api.roster(vaultPath(key), signal);
    const stored = this.storage.enrollment;

    if (!roster?.objectBackup || Boolean(roster.household) !== this.household) {
      throw new Error(this.household ? 'household_missing' : 'vault_missing');
    }

    if (roster.phase !== 'ready') {
      throw new Error('rotation_pending');
    }

    const expected = { ...key, generation: roster.key.generation };

    if (keyDomainId(api.ownerId, roster.key) !== keyDomainId(api.ownerId, expected)) {
      throw new VaultError('corrupt');
    }

    if (stored && !expiredUnapprovedPairing(stored, roster)) {
      throw new Error('unlock_existing');
    }

    await this.storage.reset();

    const binding = newBinding(api, roster.key);
    const custody = await this.openCustody(binding, pin, signal, true);

    try {
      const staged = await requestPairing(api, custody, this.storage, { household: this.household, notify }, signal);
      const { head, records, roster: installed } = await this.finishEnrollment(api, custody, staged, signal);

      const ledger = new VaultLedger(this.storage, custody, { head, records, roster: installed }, api, signal);

      await (this.household ? ledger.readHousehold() : ledger.read());

      this.activate(api, custody, head.pin.epoch, defaultUnlockIdle, signal);
    } catch (error) {
      custody.close();

      if (!this.storage.enrollment) {
        await this.storage.reset();
      }

      throw error;
    }
  }

  private async unlock(api: VaultHttp, pin: Uint8Array, milliseconds: number, signal: AbortSignal) {
    const enrollment = this.requireEnrollment(api);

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

      const { head, records, roster } = await this.finishEnrollment(api, custody, enrollment, signal);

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
  }

  private async openCustody(binding: Enrollment['binding'], pin: Uint8Array, signal: AbortSignal, provision = false) {
    const custody = await RuntimeCustody.open(this.storage, binding, pin, signal, this.keychain);

    this.opening = custody;

    await custody.unlockDevice(provision, signal, this.keychain);

    return custody;
  }

  private async finishEnrollment(api: VaultHttp, custody: RuntimeCustody, enrollment: Enrollment, signal: AbortSignal) {
    const roster = await (enrollment.joining
      ? awaitPairing(api, enrollment, signal)
      : initialRoster(api, vaultPath(enrollment.binding.key), enrollment, signal));

    if (Boolean(roster.household) !== this.household) {
      throw new VaultError('corrupt');
    }

    const verified = await installGrants(api, custody, { enrollment, storage: this.storage, roster }, signal);

    return { roster, ...verified };
  }

  private async refresh(api: VaultHttp, custody: RuntimeCustody, signal: AbortSignal) {
    const enrollment = this.requireEnrollment(api);
    const roster = await api.roster(vaultPath(enrollment.binding.key), signal);

    if (!roster) {
      throw new Error('vault_missing');
    }

    if (Boolean(roster.household) !== this.household) {
      throw new VaultError('corrupt');
    }

    const verified = await installGrants(api, custody, { enrollment, storage: this.storage, roster }, signal);

    return { roster, ...verified };
  }

  private requireEnrollment(api: VaultHttp) {
    const saved = this.storage.enrollment;

    if (!saved) {
      throw new Error(this.lockedState());
    }

    if (saved.binding.ownerId !== api.ownerId || saved.binding.origin !== api.origin) {
      throw new Error('account_mismatch');
    }

    return saved;
  }

  private requireCustody(api: VaultHttp) {
    this.requireEnrollment(api);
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

  private lockedState() {
    if (this.storage.revoked) {
      return 'revoked';
    }

    return this.storage.enrollment ? 'locked' : 'not_enrolled';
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
    const binding = this.requireEnrollment(api).binding;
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
        const { head, records, roster } = await this.refresh(fresh, custody, lifetime);

        if (this.household) {
          await new VaultLedger(this.storage, custody, { head, records, roster }, fresh, lifetime).sync();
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
