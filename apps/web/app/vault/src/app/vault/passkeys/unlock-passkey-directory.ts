import { Service, inject } from '@angular/core';

import { DatabaseHttp } from '../../shared/db/http';

export type UnlockPasskey = { id: string; label: string; labelIsCustom: boolean | null };

@Service({ autoProvided: false })
export class UnlockPasskeyDirectory {
  private readonly http = inject(DatabaseHttp);

  async list(): Promise<UnlockPasskey[]> {
    const result = await this.http.vault('/unlock-passkeys');

    return (result as { credentials: UnlockPasskey[] }).credentials;
  }

  async rename(id: string, label: string): Promise<void> {
    await this.http.vault(`/unlock-passkeys/${id}`, { label }, undefined, 'PATCH');
  }

  async revoke(id: string): Promise<void> {
    await this.http.vault(`/unlock-passkeys/${id}`, undefined, undefined, 'DELETE');
  }
}
