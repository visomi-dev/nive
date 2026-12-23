import { signal } from '@angular/core';
import {
  VaultError,
  deviceChallengeSchema,
  verifyMembershipRecord,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { membershipCrypto, isVaultPin, replicaId, type DeviceCustody } from '@visomi-stack/web-frontend-db';

import type { DatabaseHttp } from '../shared/db/http';
import type { ClientDatabase } from '../shared/db/database';
import { watchVaultActivity } from '../shared/vault/vault-auto-lock';
import type { VaultSession } from '../shared/vault/vault-session';

import { rosterSchema } from './vault-contracts';
import { checkMembership, type CheckedMembership, type MembershipOperation } from './example-membership';
import { RecoveryEnrollmentStatus } from './recovery-enrollment-status';
import { prepareCheckpointRecovery } from './example-vault-recovery';

const recoverySetupExpired = () => Object.assign(new Error(), { code: 'recovery_setup_expired' });

export class ExampleRecoverySetup {
  private saved?: () => void;
  private interrupt?: () => void;

  readonly passphrase = signal('');
  readonly pin = signal('');
  readonly wordsSaved = signal(false);
  readonly copyStatus = signal<'copied' | 'failed' | null>(null);

  readonly status: RecoveryEnrollmentStatus;

  constructor(
    private readonly api: DatabaseHttp,
    private readonly vault: VaultSession,
    private readonly database: ClientDatabase,
    private readonly document: Document,
    storage?: () => Storage | undefined,
  ) {
    this.status = new RecoveryEnrollmentStatus(storage);
  }

  confirmRecovery(): boolean {
    const confirm = this.saved;

    if (!confirm || !this.wordsSaved()) {
      return false;
    }

    confirm();

    return true;
  }

  interruptWords(): void {
    this.interrupt?.();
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
      initialKey,
      pin,
    }: { abortSignal: AbortSignal; backed: boolean; initialKey?: Uint8Array; pin?: Uint8Array },
  ) {
    const keys = await custody.publicKeys();

    abortSignal.throwIfAborted();

    const requested = await this.api.vault(
      `${path}/devices/request`,
      { deviceId: binding.deviceId, keys },
      abortSignal,
    );

    abortSignal.throwIfAborted();

    const proof = await custody.prove(deviceChallengeSchema.parse(requested));
    const primary = await custody.signMembership({
      ownerId: binding.ownerId,
      signer: binding.deviceId,
      key: binding.key,
      epoch: 1,
      previous: null,
      change: { kind: 'bootstrap', proof, memberKind: 'device' },
    });
    const head = await verifyMembershipRecord(membershipCrypto(crypto), primary);
    let recovery: Awaited<ReturnType<typeof prepareCheckpointRecovery>> | undefined;

    if (backed) {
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

    const storage = await this.database.replica(binding.ownerId, abortSignal);

    try {
      const id = replicaId(binding.ownerId, binding.key, binding.key.scope);

      await storage.stageBootstrap(id, head.pin);

      abortSignal.throwIfAborted();

      if (recovery) {
        this.status.stage(path, recovery.record, true);
      }

      try {
        await this.api.vault(
          `${path}/devices/bootstrap`,
          { primary, ...(recovery ? { recovery: recovery.record, recoveryCopy: recovery.copy } : {}) },
          abortSignal,
        );
      } catch (error) {
        abortSignal.throwIfAborted();

        const latest = await this.readMembership(path, binding, storage, abortSignal).catch(() => undefined);

        if (!latest?.verified.records.some(({ next }) => next === primary.next)) {
          throw error;
        }

        this.status.confirm(path, binding.ownerId, latest);

        return { registry: latest.registry, anchor: head.pin };
      }

      const roster = await this.api.vault(`${path}/devices`, undefined, abortSignal);

      abortSignal.throwIfAborted();

      return { registry: rosterSchema.parse(roster), anchor: head.pin };
    } finally {
      storage.close();
    }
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

  private confirmWords(
    { passphrase, expiresAt }: Awaited<ReturnType<typeof prepareCheckpointRecovery>>,
    lifetime: AbortSignal,
  ): Promise<void> {
    const timeout = AbortSignal.timeout(Math.max(0, Date.parse(expiresAt) - Date.now()));
    const abortSignal = AbortSignal.any([lifetime, timeout]);
    const cancellation = () => (timeout.aborted ? recoverySetupExpired() : new VaultError('cancelled'));

    if (abortSignal.aborted) {
      throw cancellation();
    }

    this.passphrase.set(passphrase);

    return new Promise<void>((resolve, reject) => {
      const clear = () => {
        activity.stop();
        abortSignal.removeEventListener('abort', abort);
        this.saved = undefined;
        this.interrupt = undefined;
        this.wordsSaved.set(false);
        this.copyStatus.set(null);
        this.passphrase.set('');
      };
      const abort = () => {
        clear();
        reject(cancellation());
      };

      this.saved = () => {
        clear();
        resolve();
      };

      this.interrupt = () => {
        clear();
        reject(recoverySetupExpired());
      };

      const activity = watchVaultActivity(this.document, this.interrupt);

      abortSignal.addEventListener('abort', abort, { once: true });
    });
  }
}
