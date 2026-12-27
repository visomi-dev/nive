import { Service, inject } from '@angular/core';
import type { Pending } from '@nive/web-angular/auth/session/models';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';

export type RecoveryFactor = { kind: 'totp' | 'recovery_code'; code: string };
export type RecoveryOperation = {
  operationId: string;
  expiresAt: string;
  csrfToken: string;
  assertion?: { challengeId: string; expiresAt: string; options: PublicKeyCredentialRequestOptionsJSON };
};

const endpoint = '/passkeys/recovery';

@Service({ autoProvided: false })
export class PasskeyRecovery {
  private readonly http = inject(AuthHttp);

  request(email: string, signal: AbortSignal) {
    return this.http.request<Pending>('POST', `${endpoint}/request`, { email }, signal);
  }

  verify(flowId: string, code: string, factor: RecoveryFactor | undefined, signal: AbortSignal) {
    return this.http.request<RecoveryOperation>(
      'POST',
      `${endpoint}/verify`,
      { flowId, code, ...(factor && { factor }) },
      signal,
    );
  }

  async resume(view: Window, signal: AbortSignal): Promise<RecoveryOperation | null> {
    // Resume is the narrowly scoped token bootstrap, so it cannot use AuthHttp.
    const response = await view.fetch(`/api/auth${endpoint}/resume`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'x-passkey-recovery': 'resume' },
      signal,
    });

    if (response.status === 204) {
      return null;
    }

    if (!response.ok) {
      throw new Error('recovery_resume_failed');
    }

    const operation = await response.json();

    return operation as RecoveryOperation;
  }
}
