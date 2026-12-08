import { isAbsolute } from 'node:path';

import { bootstrapDigest, bootstrapPlanSchema } from '@nive/finance';
import { keyDomainId, vaultLocalKey, VaultError, syncWatchBody } from '@visomi-stack/shared-db';
import { isVaultPin, signSyncRequest } from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

import type { AccountCredentials } from './account-credential';
import { financeInput } from './finance-errors';
import {
  applyFinanceCommand,
  financePlanDigest,
  isFinanceCommand,
  prepareImportCommand,
  readFinanceCommand,
  writeFinanceCommand,
} from './finance-protocol';
import { newBinding, RuntimeCustody } from './vault-custody';
import { signedOut, VaultHttp, VaultHttpError, vaultPath, type Target } from './vault-http';
import { VaultLedger } from './vault-ledger';
import {
  approvePairing,
  awaitPairing,
  installGrants,
  initialRoster,
  expiredUnapprovedPairing,
  prepareInitialMembership,
  requestPairing,
  type PairingNotice,
} from './vault-membership';
import type { Enrollment, FileVaultStorage } from './vault-storage';

const pinSchema = z.string().regex(/^\d{6}$/);
const joinCommand = z.strictObject({ kind: z.literal('join'), pin: pinSchema });
const unlockCommand = z.strictObject({
  kind: z.literal('unlock'),
  pin: pinSchema,
  milliseconds: z
    .number()
    .int()
    .min(1000)
    .max(8 * 60 * 60 * 1000),
});
const lockCommand = z.strictObject({ kind: z.literal('lock') });
const statusCommand = z.strictObject({ kind: z.literal('vault-status') });

export const householdActions = [joinCommand, unlockCommand, lockCommand, statusCommand] as const;

const command = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('check-init') }),
  z.strictObject({ kind: z.literal('init'), pin: pinSchema, recoveryPath: z.string().max(4096).refine(isAbsolute) }),
  joinCommand,
  z.strictObject({ kind: z.literal('pair'), requestId: z.uuid(), code: z.string().regex(/^\d{8}$/) }),
  unlockCommand,
  lockCommand,
  statusCommand,
  z.strictObject({ kind: z.literal('bootstrap'), plan: bootstrapPlanSchema }),
  readFinanceCommand,
  writeFinanceCommand,
  prepareImportCommand,
  applyFinanceCommand,
]);

export type VaultCommand = z.input<typeof command>;
export type Notice = PairingNotice | { recoverySaved: true } | { approvalDigest: string };
type Approve = (digest: string, signal: AbortSignal) => Promise<string | undefined>;
const defaultIdle = 15 * 60 * 1000;

export class VaultAgent {
  private custody?: RuntimeCustody;
  private opening?: RuntimeCustody;
  private idle = defaultIdle;
  private timeout?: NodeJS.Timeout;
  private operation?: AbortController;
  private reconciliation?: Promise<void>;
  private stopWatching?: () => void;

  constructor(
    private readonly credentials: AccountCredentials,
    private readonly origin: string,
    private readonly storage: FileVaultStorage,
    private readonly household = false,
  ) {}

  lock(): void {
    clearTimeout(this.timeout);
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.operation?.abort();
    this.custody?.close();
    this.custody = undefined;
    this.opening?.close();
  }

  async invoke(
    input: unknown,
    notify: (value: Notice) => void,
    confirmSaved: (signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
    { approve, target }: { approve?: Approve; target?: Target } = {},
  ) {
    const value = financeInput(command, input);

    if (value.kind === 'lock') {
      this.lock();

      return { status: 'locked' };
    }

    if ((this.household || isFinanceCommand(value.kind)) && this.reconciliation) {
      // A WebSocket hint can arrive between consecutive commands from the same client.
      await this.reconciliation;

      signal.throwIfAborted();
    }

    if (this.operation) {
      throw new Error('busy');
    }

    const active = new AbortController();

    this.operation = active;
    const lifetime = AbortSignal.any([signal, active.signal]);

    try {
      if (value.kind === 'vault-status' && !this.custody) {
        return { status: this.lockedState() };
      }

      const api = await VaultHttp.open(this.credentials, this.origin, lifetime);

      if ('pin' in value) {
        const result = await this.usePin(value, { api, signal: lifetime, confirmSaved, notify, target });

        return result;
      }

      const result = await this.runCommand(value, api, lifetime, approve);

      return result;
    } catch (error) {
      await this.lockForFailure(error);

      if (this.household && this.storage.revoked) {
        if (value.kind === 'vault-status') {
          return { status: 'revoked' };
        }

        throw new Error('revoked', { cause: error });
      }

      throw error;
    } finally {
      this.opening = undefined;
      this.operation = undefined;
    }
  }

  private async usePin(
    value: Extract<z.output<typeof command>, { pin: string }>,
    {
      api,
      signal,
      confirmSaved,
      notify,
      target,
    }: {
      api: VaultHttp;
      signal: AbortSignal;
      confirmSaved: (signal: AbortSignal) => Promise<void>;
      notify: (value: Notice) => void;
      target?: Target;
    },
  ) {
    const password = new TextEncoder().encode(value.pin);

    value.pin = '';

    try {
      switch (value.kind) {
        case 'init':
          await this.init(api, password, value.recoveryPath, confirmSaved, signal);

          return { status: 'initialized' };
        case 'join':
          await this.join(api, password, notify, signal, target);

          return { status: 'joined' };
        case 'unlock':
          await this.unlock(api, password, value.milliseconds, signal);

          return { status: 'unlocked' };
      }
    } finally {
      password.fill(0);
    }
  }

  private async runCommand(value: z.output<typeof command>, api: VaultHttp, signal: AbortSignal, approve?: Approve) {
    if (value.kind === 'check-init') {
      await this.initialKey(api, signal);

      return { status: 'available' };
    }

    const custody = this.requireCustody(api);

    if (value.kind === 'bootstrap' || value.kind === 'apply-plan') {
      return this.applyReviewed(value, { api, custody, signal }, approve);
    }

    const { head, roster } = await this.refresh(api, custody, signal);
    const ledger = new VaultLedger(this.storage, custody, head, api, signal);

    this.touch();

    if (this.household) {
      await ledger.sync();

      return { status: 'unlocked' };
    }

    if (value.kind === 'pair') {
      await approvePairing(api, custody, { roster, head, id: value.requestId, code: value.code }, signal);

      return { status: 'paired' };
    }

    if (value.kind === 'finance-read') {
      return ledger.query(value.read);
    }

    if (value.kind === 'finance-write') {
      return ledger.change(head, { requestId: value.requestId, operations: [value.operation] });
    }

    if (value.kind === 'prepare-import') {
      return ledger.prepareImport(value.batch);
    }

    const saved = await ledger.read();

    return {
      status: 'unlocked',
      accounts: saved?.accounts.length ?? 0,
      transactions: saved?.movements.length ?? 0,
      budgets: saved?.budgets.length ?? 0,
    };
  }

  private async applyReviewed(
    value: Extract<VaultCommand, { kind: 'bootstrap' | 'apply-plan' }>,
    { api, custody, signal }: { api: VaultHttp; custody: RuntimeCustody; signal: AbortSignal },
    approve?: Approve,
  ) {
    const digest = await (value.kind === 'bootstrap' ? bootstrapDigest(value.plan) : financePlanDigest(value.plan));
    const approved = await approve?.(digest, signal);

    signal.throwIfAborted();

    if (!approved) {
      return { status: 'declined' };
    }

    if (approved !== digest) {
      throw new Error('plan_changed');
    }

    const { head } = await this.refresh(api, custody, signal);
    const ledger = new VaultLedger(this.storage, custody, head, api, signal);

    this.touch();

    if (value.kind === 'bootstrap') {
      const status = await ledger.bootstrap(head, value.plan, approved);

      return { status };
    }

    if ('batch' in value.plan) {
      return ledger.applyImport(head, value.plan, approved);
    }

    return ledger.change(head, value.plan, approved);
  }

  private async initialKey(api: VaultHttp, signal: AbortSignal) {
    const target = await api.workspace(signal, true);
    const key = { ...vaultLocalKey(target), generation: 1 };

    const roster = await api.roster(vaultPath(key), signal);

    if (roster) {
      throw new Error(this.storage.enrollment?.initializing ? 'init_resume' : 'vault_exists');
    }

    if (this.storage.enrollment && !this.storage.enrollment.initializing) {
      throw new Error('vault_exists');
    }

    return key;
  }

  private async init(
    api: VaultHttp,
    pin: Uint8Array,
    path: string,
    confirm: (signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
  ) {
    const key = await this.initialKey(api, signal);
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

      const staged = await prepareInitialMembership(api, custody, path, confirm, signal);

      await this.storage.setEnrollment(staged);

      const { head } = await this.finishEnrollment(api, custody, staged, signal);

      await new VaultLedger(this.storage, custody, head, api, signal).initialize(head);

      this.activate(api, custody, head.pin.epoch, defaultIdle, signal);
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
      const { head } = await this.finishEnrollment(api, custody, staged, signal);

      const ledger = new VaultLedger(this.storage, custody, head, api, signal);

      await (this.household ? ledger.sync() : ledger.read());

      this.activate(api, custody, head.pin.epoch, defaultIdle, signal);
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

      const { head, roster } = await this.finishEnrollment(api, custody, enrollment, signal);

      // A process can stop after membership reaches the server and before the empty ledger write.
      if (this.household) {
        await new VaultLedger(this.storage, custody, head, api, signal).sync();
      } else if (enrollment.initializing || roster.membership.records[0]?.payload.signer === binding.deviceId) {
        await new VaultLedger(this.storage, custody, head, api, signal).initialize(head);
      }

      this.activate(api, custody, head.pin.epoch, milliseconds, signal);
    } catch (error) {
      custody.close();

      throw error;
    }
  }

  private async lockForFailure(error: unknown) {
    if (this.household || this.storage.revoked || this.custody?.vault.state === 'corrupt' || signedOut(error)) {
      this.lock();
    }

    if (this.household && error instanceof VaultHttpError && error.code === 'scope_access_denied') {
      await this.storage.reset(true);
    }
  }

  private async openCustody(binding: Enrollment['binding'], pin: Uint8Array, signal: AbortSignal, provision = false) {
    if (!isVaultPin(pin)) {
      throw new VaultError('pin-invalid');
    }

    const custody = await RuntimeCustody.open(this.storage, binding, pin, signal);

    this.opening = custody;
    const cancel = () => custody.close();

    signal.addEventListener('abort', cancel, { once: true });

    try {
      signal.throwIfAborted();

      await custody.device.unlock(provision);

      signal.throwIfAborted();

      return custody;
    } catch (error) {
      custody.close();

      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  private async finishEnrollment(api: VaultHttp, custody: RuntimeCustody, enrollment: Enrollment, signal: AbortSignal) {
    const path = vaultPath(enrollment.binding.key);
    const roster = await (enrollment.joining
      ? awaitPairing(api, enrollment, signal)
      : initialRoster(api, path, enrollment, signal));

    if (Boolean(roster.household) !== this.household) {
      throw new VaultError('corrupt');
    }

    const head = await installGrants(api, custody, { enrollment, storage: this.storage, roster }, signal);

    return { roster, head };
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

    const head = await installGrants(api, custody, { enrollment, storage: this.storage, roster }, signal);

    return { head, roster };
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
        if (this.operation) {
          schedule(1000);

          return;
        }

        const reconciliation = reconcile();

        this.reconciliation = reconciliation;
        void reconciliation
          .finally(() => {
            this.reconciliation = undefined;
          })
          .catch(() => undefined);
      }, delay);
    };
    const reconcile = async () => {
      const active = new AbortController();

      this.operation = active;

      try {
        const fresh = await VaultHttp.open(this.credentials, this.origin, signal);
        const { head } = await this.refresh(fresh, custody, signal);

        if (this.household) {
          await new VaultLedger(this.storage, custody, head, fresh, signal).sync();
        }

        if (head.pin.epoch !== epoch || !socket?.connected) {
          this.watch(fresh, custody, head.pin.epoch);
        }
      } catch (error) {
        await this.lockForFailure(error);
      } finally {
        this.operation = undefined;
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
