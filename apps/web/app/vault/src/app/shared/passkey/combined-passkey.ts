import { Service, inject } from '@angular/core';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import type { Pending, SessionView } from '@nive/web-angular/auth/session/models';

import { combinedPrfInput } from './combined-prf';
import { createCombinedCredential, getCombinedCredential, type registrationFields } from './combined-webauthn';

type Options<T> = { challengeId: string; options: T };
export type CombinedRegistration = { challengeId: string; response: ReturnType<typeof registrationFields> };

const endpoint = '/passkeys/combined';

@Service({ autoProvided: false })
export class CombinedPasskey {
  private readonly http = inject(AuthHttp);

  async create(view: Window, email: string, preview: boolean, signal: AbortSignal) {
    const { challengeId, options } = await this.http.request<Options<PublicKeyCredentialCreationOptionsJSON>>(
      'POST',
      `${endpoint}/registration/options`,
      { email, ...(preview && { preview: true }) },
      signal,
    );
    const { response, secret } = await createCombinedCredential(view, options, combinedPrfInput, signal);

    return { registration: { challengeId, response }, secret };
  }

  register(registration: CombinedRegistration, signal: AbortSignal, resume: boolean) {
    return this.http.request<SessionView & Partial<Pending>>(
      'POST',
      `${endpoint}/registration/verify`,
      { ...registration, ...(resume && { resume: true }) },
      signal,
    );
  }

  async authenticate(view: Window, signal: AbortSignal, only?: string, accountOnly = false, intent?: string) {
    const { challengeId, options } = await this.http.request<Options<PublicKeyCredentialRequestOptionsJSON>>(
      'POST',
      `${endpoint}/authentication/options`,
      { ...(only && { credentialId: only }), ...(intent && { intent }) },
      signal,
    );
    const input = accountOnly ? undefined : combinedPrfInput;
    const { response, secret } = await getCombinedCredential(view, options, signal, input, only);

    try {
      await this.http.request<SessionView>(
        'POST',
        `${endpoint}/authentication/verify`,
        { challengeId, response, ...(intent && { intent }) },
        signal,
      );

      return { id: response.id, secret };
    } catch (error) {
      secret?.fill(0);

      throw error;
    }
  }
}
