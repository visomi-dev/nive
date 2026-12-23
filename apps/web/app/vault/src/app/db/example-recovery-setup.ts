import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import {
  VaultError,
  deviceChallengeSchema,
  verifyMembershipRecord,
  type WrappingContext,
  type MembershipRecord,
} from '@visomi-stack/shared-db';
import { membershipCrypto, isVaultPin, replicaId, type DeviceCustody } from '@visomi-stack/web-frontend-db';

import type { DatabaseHttp } from '../shared/db/http';
import type { ClientDatabase } from '../shared/db/database';
import type { VaultSession } from '../shared/vault/vault-session';

import { rosterSchema } from './vault-contracts';
import { checkMembership, type CheckedMembership, type MembershipOperation } from './example-membership';
import { RecoveryEnrollmentStatus } from './recovery-enrollment-status';
import { prepareCheckpointRecovery } from './example-vault-recovery';

type BootstrapStorage = MembershipOperation['storage'];
type BootstrapAttempt = NonNullable<Awaited<ReturnType<BootstrapStorage['bootstrapAttempt']>>>;

export class ExampleRecoverySetup {
  private saved?: () => void;

  readonly passphrase = signal('');
  readonly pin = signal('');
  readonly wordsSaved = signal(false);
  readonly copyStatus = signal<'copied' | 'failed' | null>(null);

  readonly status: RecoveryEnrollmentStatus;

  constructor(
    private readonly api: DatabaseHttp,
    private readonly vault: VaultSession,
    private readonly database: ClientDatabase,
    storage?: () => Storage | undefined,
  ) {
    this.status = new RecoveryEnrollmentStatus(storage);
  }

  confirmRecovery(): boolean {
    const confirm = this.saved;

    if (!confirm || !this.wordsSaved()) {
      return false;
    }

    this.saved = undefined;
    confirm();

    return true;
  }

  async copyWords(clipboard: Pick<Clipboard, 'writeText'> | undefined): Promise<void> {
    const confirm = this.saved;

    if (!confirm) {
      return;
    }

    if (!clipboard) {
      this.copyStatus.set('failed');

      return;
    }

    try {
      // Safari requires the write to begin during the click, before any asynchronous work.
      await clipboard.writeText(this.passphrase());

      if (this.saved === confirm) {
        this.copyStatus.set('copied');
      }
    } catch {
      if (this.saved === confirm) {
        this.copyStatus.set('failed');
      }
    }
  }

  async enroll(
    path: string,
    context: MembershipOperation,
    method?: WrappingContext['method'],
  ): Promise<CheckedMembership & { recoveryDeviceId: string }> {
    const { binding, custody, signal: abortSignal, storage } = context;
    const pin = method === 'pin-argon2id' ? new TextEncoder().encode(this.pin()) : undefined;

    this.pin.set('');

    try {
      if (pin && !isVaultPin(pin)) {
        throw new VaultError('pin-invalid');
      }

      const response = await this.api.vault(`${path}/devices`, undefined, abortSignal);
      const registry = rosterSchema.parse(response);

      if (registry.phase !== 'ready' || registry.key.generation !== binding.key.generation) {
        throw new VaultError('recovery-required');
      }

      const verified = await checkMembership(registry, binding.ownerId, storage, binding.key);

      const recovery = await prepareCheckpointRecovery(this.api, path, this.vault, {
        binding,
        custody,
        head: verified.head,
        signal: abortSignal,
        pin,
        generations: registry.history,
      });

      this.status.resume(path, binding.ownerId);
      this.status.stage(path, recovery.record, false);

      await this.confirmWords(recovery, abortSignal);

      abortSignal.throwIfAborted();

      this.status.stage(path, recovery.record, true);

      const approval = await this.api.approveRecovery(path, { ...recovery.record, recoveryCopy: recovery.copy }).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );

      abortSignal.throwIfAborted();

      const latest = await this.readMembership(path, binding, storage, abortSignal);

      this.status.confirm(path, binding.ownerId, latest);

      const recoveryDeviceId = recovery.copy.recipient.deviceId;

      if (
        latest.verified.head.members.get(recoveryDeviceId)?.memberKind !== 'recovery' ||
        latest.verified.records.every(({ next }) => next !== recovery.record.next) ||
        latest.registry.devices.every(
          ({ id, recoveryCopyAvailable }) => id !== recoveryDeviceId || !recoveryCopyAvailable,
        )
      ) {
        throw approval.ok ? new VaultError('recovery-required') : approval.error;
      }

      return { ...latest, recoveryDeviceId };
    } finally {
      pin?.fill(0);
    }
  }

  async bootstrap(
    path: string,
    binding: WrappingContext,
    custody: DeviceCustody,
    {
      abortSignal,
      backed,
      deferred,
      initialKey,
      pin,
    }: { abortSignal: AbortSignal; backed: boolean; deferred?: boolean; initialKey?: Uint8Array; pin?: Uint8Array },
  ) {
    const storage = await this.database.replica(binding.ownerId, abortSignal);
    const id = replicaId(binding.ownerId, binding.key, binding.key.scope);

    const prepare = async (defer: boolean, previous?: MembershipRecord) => {
      const primary = await (previous ?? this.requestPrimary(path, binding, custody, abortSignal));
      let recovery: Awaited<ReturnType<typeof prepareCheckpointRecovery>> | undefined;

      if (backed && !defer) {
        const head = await verifyMembershipRecord(membershipCrypto(crypto), primary);

        const prepared = await prepareCheckpointRecovery(this.api, path, this.vault, {
          binding,
          custody,
          head,
          signal: abortSignal,
          initialKey,
          pin,
        });

        this.status.resume(path, binding.ownerId);
        this.status.stage(path, prepared.record, false);

        await this.confirmWords(prepared, abortSignal);

        recovery = prepared;
      }

      abortSignal.throwIfAborted();

      return storage.stageBootstrap(
        id,
        {
          primary,
          deferred: defer,
          ...(recovery && { recovery: recovery.record, recoveryCopy: recovery.copy }),
        },
        Boolean(previous),
      );
    };

    try {
      const staged = await storage.bootstrapAttempt(id);
      const attempt = await (staged ?? prepare(Boolean(deferred)));
      const operation = { binding, storage, signal: abortSignal };
      const latest = await this.submitBootstrap(path, attempt, operation);

      if (latest) {
        return { registry: latest.registry };
      }

      const fallback = await prepare(false, attempt.primary);
      const reconciled = await this.submitBootstrap(path, fallback, operation);

      if (!reconciled) {
        throw new VaultError('unavailable');
      }

      return { registry: reconciled.registry };
    } finally {
      storage.close();
    }
  }

  private async submitBootstrap(
    path: string,
    attempt: BootstrapAttempt,
    { binding, storage, signal: abortSignal }: Pick<MembershipOperation, 'binding' | 'storage' | 'signal'>,
  ): Promise<CheckedMembership | undefined> {
    const { deferred, ...body } = attempt;

    if (body.primary.payload.signer !== binding.deviceId) {
      throw new VaultError('revision-conflict');
    }

    if (body.recovery) {
      this.status.stage(path, body.recovery, true);
    }

    abortSignal.throwIfAborted();

    const result = await this.api
      .vault(`${path}/${deferred ? 'recovery-deferral' : 'devices/bootstrap'}`, body, abortSignal)
      .then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );

    abortSignal.throwIfAborted();

    const latest = await this.readMembership(path, binding, storage, abortSignal).catch((error: unknown) => {
      if (error instanceof HttpErrorResponse && error.error?.error === 'key_scope_uninitialized') {
        return undefined;
      }

      throw result.ok ? error : result.error;
    });

    if (latest) {
      this.status.confirm(path, binding.ownerId, latest);

      return latest;
    }

    if (result.ok) {
      throw new VaultError('unavailable');
    }

    const failure = result.error;

    if (failure instanceof HttpErrorResponse) {
      const code = failure.error?.error;

      if (deferred && failure.status === 404 && (!code || code === 'not_found')) {
        return undefined;
      }

      if (code === 'device_challenge_invalid') {
        // Legacy servers consumed challenges before committing membership, so retain the old anchor.
        const id = replicaId(binding.ownerId, binding.key, binding.key.scope);

        await storage.retireBootstrap(id, attempt);
      }
    }

    return Promise.reject(failure);
  }

  private async requestPrimary(
    path: string,
    binding: WrappingContext,
    custody: DeviceCustody,
    abortSignal: AbortSignal,
  ): Promise<MembershipRecord> {
    const keys = await custody.publicKeys();

    abortSignal.throwIfAborted();

    const requested = await this.api.vault(
      `${path}/devices/request`,
      { deviceId: binding.deviceId, keys },
      abortSignal,
    );
    const proof = await custody.prove(deviceChallengeSchema.parse(requested));

    return custody.signMembership({
      ownerId: binding.ownerId,
      signer: binding.deviceId,
      key: binding.key,
      epoch: 1,
      previous: null,
      change: { kind: 'bootstrap', proof, memberKind: 'device' },
    });
  }

  private async readMembership(
    path: string,
    binding: WrappingContext,
    storage: MembershipOperation['storage'],
    abortSignal: AbortSignal,
  ): Promise<CheckedMembership> {
    const raw = await this.api.vault(`${path}/devices`, undefined, abortSignal);
    const registry = rosterSchema.parse(raw);

    abortSignal.throwIfAborted();

    const verified = await checkMembership(registry, binding.ownerId, storage, binding.key);

    abortSignal.throwIfAborted();

    return { registry, verified };
  }

  private async confirmWords(
    { passphrase, deadline }: Awaited<ReturnType<typeof prepareCheckpointRecovery>>,
    lifetime: AbortSignal,
  ): Promise<void> {
    const timeout = AbortSignal.timeout(Math.max(0, Math.ceil(deadline - performance.now())));
    const abortSignal = AbortSignal.any([lifetime, timeout]);
    const cancellation = () =>
      timeout.aborted ? Object.assign(new Error(), { code: 'recovery_setup_expired' }) : new VaultError('cancelled');

    if (abortSignal.aborted) {
      throw cancellation();
    }

    this.passphrase.set(passphrase);
    let abort: () => void;

    try {
      await new Promise<void>((resolve, reject) => {
        this.saved = resolve;
        abort = () => reject(cancellation());

        abortSignal.addEventListener('abort', abort, { once: true });
      });
    } finally {
      abortSignal.removeEventListener('abort', abort!);
      this.saved = undefined;
      this.wordsSaved.set(false);
      this.copyStatus.set(null);
      this.passphrase.set('');
    }
  }
}
