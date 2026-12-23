import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Service, inject } from '@angular/core';
import { Session } from '@nive/web-angular/auth/session/session';
import { VaultError } from '@visomi-stack/shared-db';

import { forgetCombinedInput } from '../../shared/passkey/combined-prf';
import { checkMembership } from '../../db/example-membership';
import { hasVerifiedBackup } from '../../db/deferred-recovery';
import { rosterSchema, vaultLocalKey, vaultPrivatePath, type VaultTarget } from '../../db/vault-contracts';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { ClientDatabase } from '../../shared/db/database';
import { VaultSession } from '../../shared/vault/vault-session';
import { DatabaseHttp } from '../../shared/db/http';

export type UnlockPasskey = {
  id: string;
  credentialId?: string;
  label: string;
  labelIsCustom: boolean | null;
  combined?: true;
};

@Service({ autoProvided: false })
export class UnlockPasskeyDirectory {
  private readonly document = inject(DOCUMENT);
  private readonly http = inject(DatabaseHttp);
  private readonly database = inject(ClientDatabase);
  private readonly vault = inject(VaultSession);
  private readonly workspaces = inject(VaultWorkspaces);
  private readonly session = inject(Session);

  async backupRequired(removedId: string): Promise<Pick<VaultTarget, 'tenantId' | 'scopeId'> | null> {
    const abortSignal = this.session.cancellation();

    await this.workspaces.load(abortSignal);

    const page = this.workspaces.page();

    if (!page || this.workspaces.loadFailure()) {
      throw new VaultError('unavailable');
    }

    const activeCredentials = await this.list();
    const credentialId = activeCredentials.find(({ id }) => id === removedId)?.credentialId;

    if (!credentialId) {
      throw new VaultError('unavailable');
    }

    const registered = new Set(
      activeCredentials.flatMap((credential) => (credential.credentialId ? [credential.credentialId] : [])),
    );
    let after = page.next;

    while (after) {
      await this.workspaces.load(abortSignal, after);

      if (this.workspaces.loadFailure()) {
        throw new VaultError('unavailable');
      }

      after = this.workspaces.page()?.next ?? null;
    }

    for (const { tenantId, scopeId } of this.workspaces.page()?.items ?? []) {
      const target = { tenantId, scopeId };
      const needed = await this.requiresBackup(target, credentialId, registered, abortSignal);

      if (needed) {
        return target;
      }
    }

    return null;
  }

  async list(): Promise<UnlockPasskey[]> {
    const result = await this.http.vault('/unlock-passkeys');

    return (result as { credentials: UnlockPasskey[] }).credentials;
  }

  async rename(id: string, label: string): Promise<void> {
    await this.http.vault(`/unlock-passkeys/${id}`, { label }, undefined, 'PATCH');
  }

  async revoke(id: string, entry?: UnlockPasskey): Promise<void> {
    await this.http.vault(`/unlock-passkeys/${id}`, undefined, undefined, 'DELETE');

    if (entry?.combined && entry.credentialId && this.document.defaultView) {
      forgetCombinedInput(this.document.defaultView, entry.credentialId);
    }
  }

  private async requiresBackup(
    target: Pick<VaultTarget, 'tenantId' | 'scopeId'>,
    removedId: string,
    registered: Set<string>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const key = vaultLocalKey(target);
    const binding = await this.vault.localLatestBinding(key);

    if (!binding) {
      return false;
    }

    const alternate = await this.vault.localAlternate(binding);
    const methods = [binding, alternate];
    const affected = methods.some((method) => method?.method === 'passkey-prf' && method.methodId === removedId);

    if (!affected) {
      return false;
    }

    const independent = methods.some((method) => {
      if (!method || method.methodId === removedId) {
        return false;
      }

      return method.method === 'pin-argon2id' || registered.has(method.methodId);
    });

    if (independent) {
      return false;
    }

    const raw = await this.http
      .vault(`${vaultPrivatePath(target)}/devices`, undefined, signal)
      .catch((error: unknown) => {
        if (error instanceof HttpErrorResponse && error.error?.error === 'key_scope_uninitialized') {
          return undefined;
        }

        throw error;
      });

    if (!raw) {
      return false;
    }

    const registry = rosterSchema.parse(raw);
    const storage = await this.database.replica(binding.ownerId, signal);

    try {
      const verified = await checkMembership(registry, binding.ownerId, storage, key);
      const active = registry.devices.some(({ id, revokedAt }) => id === binding.deviceId && !revokedAt);

      return active && !hasVerifiedBackup({ registry, verified, deviceId: binding.deviceId });
    } finally {
      storage.close();
    }
  }
}
