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

import { rosterSchema } from './vault-contracts';
import {
  checkMembership,
  commitMembership,
  type CheckedMembership,
  type MembershipOperation,
} from './example-membership';
import { prepareCheckpointRecovery } from './example-vault-recovery';

export class ExampleRecoverySetup {
  private saved?: () => void;
  private recoveryText = '';

  readonly recoveryDownload = signal('');
  readonly passphrase = signal('');
  readonly pin = signal('');
  readonly recoverySaved = signal(false);
  readonly copyStatus = signal<'copied' | 'failed' | null>(null);

  constructor(
    private readonly api: DatabaseHttp,
    private readonly vault: VaultSession,
    private readonly database: ClientDatabase,
  ) {}

  confirmRecovery(): void {
    if (this.recoverySaved()) {
      this.saved?.();
    }
  }

  async copyRecoveryKey(clipboard: Pick<Clipboard, 'writeText'> | undefined): Promise<void> {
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
      await clipboard.writeText(this.recoveryText);

      if (this.saved === confirm) {
        this.recoverySaved.set(true);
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

      const recovery = await prepareCheckpointRecovery(this.api, path, this.vault, {
        binding,
        custody,
        head: verified.head,
        signal: abortSignal,
        pin,
        generations: registry.history,
      });

      await this.confirmFile(recovery, abortSignal);

      const committed = await commitMembership(this.api, path, context, { registry, verified }, recovery.record);

      return committed;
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

      await this.confirmFile(prepared, abortSignal);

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

  private async confirmFile(
    { file, passphrase, expiresAt }: Awaited<ReturnType<typeof prepareCheckpointRecovery>>,
    lifetime: AbortSignal,
  ): Promise<void> {
    const timeout = AbortSignal.timeout(Math.max(0, Date.parse(expiresAt) - Date.now()));
    const abortSignal = AbortSignal.any([lifetime, timeout]);
    const cancellation = () =>
      timeout.aborted ? Object.assign(new Error(), { code: 'recovery_setup_expired' }) : new VaultError('cancelled');

    if (abortSignal.aborted) {
      throw cancellation();
    }

    const text = await file.text();

    if (abortSignal.aborted) {
      throw cancellation();
    }

    const url = URL.createObjectURL(file);

    this.recoveryText = text;
    this.passphrase.set(passphrase);
    this.recoveryDownload.set(url);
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
      this.recoveryText = '';
      this.recoverySaved.set(false);
      this.copyStatus.set(null);
      this.recoveryDownload.set('');
      this.passphrase.set('');
      URL.revokeObjectURL(url);
    }
  }
}
