import { DOCUMENT, Location } from '@angular/common';
import { Service, inject } from '@angular/core';
import { Router } from '@angular/router';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { listVaultPasskeyIds } from '../shared/vault/unlock-passkeys';
import { ExamplePairingDraft, openPairingDevice } from '../db/example-pairing-draft';
import { ExamplePairingEnrollment } from '../db/example-pairing-enrollment';
import { vaultHouseholdPath, vaultPrivatePath, type VaultTarget } from '../db/vault-contracts';
import { ClientDatabase } from '../shared/db/database';
import { DatabaseHttp } from '../shared/db/http';
import { VaultSession } from '../shared/vault/vault-session';

@Service({ autoProvided: false })
export class HouseholdApi {
  private readonly http = inject(DatabaseHttp);
  private readonly auth = inject(AuthHttp);
  private readonly database = inject(ClientDatabase);
  private readonly vault = inject(VaultSession);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly document = inject(DOCUMENT);

  request(
    target: Pick<VaultTarget, 'tenantId' | 'scopeId'>,
    path: string,
    { body, abortSignal, method }: { body?: unknown; abortSignal?: AbortSignal; method?: 'DELETE' } = {},
  ) {
    return this.http.vault(vaultHouseholdPath(target) + path, body, abortSignal, method);
  }

  enrollment(target: VaultTarget, rpId: string) {
    return new ExamplePairingEnrollment({
      api: this.http,
      database: this.database,
      vault: this.vault,
      crypto: this.document.defaultView!.crypto,
      rpId,
      path: vaultPrivatePath(target),
      backed: true,
      target,
      use: 'household',
    });
  }

  draft(target: VaultTarget, inviteId: string) {
    return new ExamplePairingDraft(target, this.document.defaultView!, this.router, this.location, {
      api: this.http,
      inviteId,
      use: 'household',
    });
  }

  provision(options: Omit<Parameters<typeof openPairingDevice>[0], 'auth' | 'view' | 'vault'> & { use: 'household' }) {
    return openPairingDevice({
      ...options,
      auth: this.auth,
      view: this.document.defaultView!,
      vault: this.vault,
    });
  }

  credentials(abortSignal: AbortSignal) {
    return listVaultPasskeyIds(this.auth, abortSignal);
  }
}
