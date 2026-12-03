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
import type { VaultSession } from '../shared/vault/vault-session';

import { rosterSchema } from './example-contracts';
import {
  checkMembership,
  commitMembership,
  recordLegacyApproval,
  type CheckedMembership,
  type MembershipOperation,
} from './example-membership';
import { prepareCheckpointRecovery, prepareRecovery } from './example-vault-recovery';

export class ExampleRecoverySetup {
  private saved?: () => void;

  readonly recoveryDownload = signal('');
  readonly pin = signal('');
  readonly downloaded = signal(false);

  constructor(
    private readonly api: DatabaseHttp,
    private readonly vault: VaultSession,
    private readonly database: ClientDatabase,
  ) {}

  confirmRecovery(): void {
    if (this.downloaded()) {
      this.saved?.();
    }
  }

  async enroll(
    path: string,
    context: MembershipOperation,
    method?: WrappingContext['method'],
  ): Promise<CheckedMembership> {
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

      if (verified) {
        const recovery = await prepareCheckpointRecovery(this.api, path, this.vault, {
          binding,
          custody,
          head: verified.head,
          signal: abortSignal,
          pin,
          generations: registry.history,
        });

        await this.confirmFile(recovery.file, abortSignal, recovery.expiresAt);

        const committed = await commitMembership(this.api, path, context, { registry, verified }, recovery.record);

        return committed;
      }

      const approval = await this.confirmed(path, binding, custody, { epoch: registry.epoch, abortSignal, pin });
      const raw = await this.api.vault(`${path}/devices/approve`, approval, abortSignal);

      abortSignal.throwIfAborted();

      return { registry: recordLegacyApproval(registry, approval.proof, raw) };
    } finally {
      pin?.fill(0);
    }
  }

  async confirmed(
    path: string,
    binding: WrappingContext,
    custody: DeviceCustody,
    {
      epoch,
      abortSignal,
      initialKey,
      pin,
    }: { epoch: number; abortSignal: AbortSignal; initialKey?: Uint8Array; pin?: Uint8Array },
  ) {
    if (!this.vault.canResume(binding)) {
      throw new VaultError('locked');
    }

    const recovery = await prepareRecovery(this.api, path, this.vault, {
      binding,
      custody,
      epoch,
      signal: abortSignal,
      initialKey,
      pin,
    });

    initialKey?.fill(0);

    await this.confirmFile(recovery.file, abortSignal, recovery.approval.proof.expiresAt);

    abortSignal.throwIfAborted();

    if (!this.vault.canResume(binding)) {
      throw new VaultError('locked');
    }

    return recovery.approval;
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
    let recovery;

    if (backed) {
      const prepared = await prepareCheckpointRecovery(this.api, path, this.vault, {
        binding,
        custody,
        head,
        signal: abortSignal,
        initialKey,
        pin,
      });

      await this.confirmFile(prepared.file, abortSignal, prepared.expiresAt);

      recovery = prepared.record;
    }

    abortSignal.throwIfAborted();

    const storage = await this.database.replica(binding.ownerId, abortSignal);

    try {
      const id = replicaId(binding.ownerId, binding.key, binding.key.scope);

      await storage.stageBootstrap(id, head.pin);
    } finally {
      storage.close();
    }

    await this.api.vault(`${path}/devices/bootstrap`, { primary, ...(recovery ? { recovery } : {}) }, abortSignal);

    abortSignal.throwIfAborted();

    const roster = await this.api.vault(`${path}/devices`, undefined, abortSignal);

    abortSignal.throwIfAborted();

    return { registry: rosterSchema.parse(roster), anchor: head.pin };
  }

  private async confirmFile(file: Blob, lifetime: AbortSignal, expiresAt: string): Promise<void> {
    const timeout = AbortSignal.timeout(Math.max(0, Date.parse(expiresAt) - Date.now()));
    const abortSignal = AbortSignal.any([lifetime, timeout]);

    abortSignal.throwIfAborted();
    const url = URL.createObjectURL(file);

    this.downloaded.set(false);
    this.recoveryDownload.set(url);
    let abort: () => void;

    try {
      await new Promise<void>((resolve, reject) => {
        this.saved = resolve;
        abort = () =>
          reject(
            timeout.aborted
              ? Object.assign(new Error(), { code: 'recovery_setup_expired' })
              : new VaultError('cancelled'),
          );

        abortSignal.addEventListener('abort', abort, { once: true });
      });
    } finally {
      abortSignal.removeEventListener('abort', abort!);
      this.saved = undefined;
      this.downloaded.set(false);
      this.recoveryDownload.set('');
      URL.revokeObjectURL(url);
    }
  }
}
