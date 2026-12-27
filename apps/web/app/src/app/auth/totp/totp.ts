import { Service, inject } from '@angular/core';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import type { ChangeProofRef } from '@nive/web-angular/auth/shared/change-proof/change-proof';
import type { SessionResult } from '@nive/web-angular/auth/session/models';

export type TotpSetup = { enrollmentId: string; secret: string; uri: string };
export type BackupResult = SessionResult & { recoveryCodes: string[] };

@Service({ autoProvided: false })
export class Totp {
  private readonly http = inject(AuthHttp);

  setup(proof: ChangeProofRef): Promise<TotpSetup> {
    return this.http.request('POST', '/totp/setup', { proof });
  }

  confirm(enrollmentId: string, code: string): Promise<BackupResult> {
    return this.http.request('POST', '/totp/confirm', { enrollmentId, code });
  }

  remove(proof: ChangeProofRef): Promise<SessionResult> {
    return this.http.request('DELETE', '/totp', { proof });
  }

  regenerate(proof: ChangeProofRef): Promise<BackupResult> {
    return this.http.request('POST', '/recovery-codes/regenerate', { proof });
  }
}
