import { Service, inject } from '@angular/core';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import type { Pending, SessionView } from '@nive/web-angular/auth/session/models';

import { combinedInput, combinedInputs } from './combined-prf';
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
    const input = view.crypto.getRandomValues(new Uint8Array(32));
    const { response, secret } = await createCombinedCredential(view, options, input, signal);

    return { registration: { challengeId, response }, input, secret };
  }

  register(registration: CombinedRegistration, signal: AbortSignal) {
    return this.http.request<SessionView & Partial<Pending>>(
      'POST',
      `${endpoint}/registration/verify`,
      registration,
      signal,
    );
  }

  async authenticate(view: Window, signal: AbortSignal, only?: string, accountOnly = false) {
    const { challengeId, options } = await this.http.request<Options<PublicKeyCredentialRequestOptionsJSON>>(
      'POST',
      `${endpoint}/authentication/options`,
      {},
      signal,
    );
    const first = only && !accountOnly && combinedInput(view, only);
    const inputs = only || accountOnly ? {} : combinedInputs(view);

    if (only && first) {
      inputs[only] = { first };
    }

    const { response, secret } = await getCombinedCredential(view, options, signal, inputs, only);

    try {
      await this.http.request<SessionView>(
        'POST',
        `${endpoint}/authentication/verify`,
        { challengeId, response },
        signal,
      );

      return { id: response.id, secret };
    } catch (error) {
      secret?.fill(0);

      throw error;
    }
  }
}
