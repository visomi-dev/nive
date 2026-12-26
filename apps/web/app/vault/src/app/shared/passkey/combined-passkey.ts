import { Service, inject } from '@angular/core';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import type { Pending, SessionView } from '@nive/web-angular/auth/session/models';
import type { VaultPrfUses } from '@visomi-stack/web-frontend-db';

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
    const { response, evaluation } = await createCombinedCredential(view, options, signal, ['personal']);

    return { registration: { challengeId, response }, evaluation };
  }

  register({ challengeId, response }: CombinedRegistration, signal: AbortSignal, resume: boolean) {
    // A resumed registration can come from session storage.
    const {
      id,
      rawId,
      response: { clientDataJSON, attestationObject, transports },
    } = response;

    return this.http.request<SessionView & Partial<Pending>>(
      'POST',
      `${endpoint}/registration/verify`,
      {
        challengeId,
        response: {
          id,
          rawId,
          type: 'public-key',
          response: { clientDataJSON, attestationObject, transports },
        },
        ...(resume && { resume: true }),
      },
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
    let uses: VaultPrfUses | undefined;

    if (!accountOnly && !intent) {
      uses = only ? ['personal'] : ['personal', 'household'];
    }

    const { response, evaluation } = await getCombinedCredential(view, options, signal, uses, only);

    try {
      await this.http.request<SessionView>(
        'POST',
        `${endpoint}/authentication/verify`,
        { challengeId, response, ...(intent && { intent }) },
        signal,
      );

      signal.throwIfAborted();

      return { id: response.id, evaluation };
    } catch (error) {
      evaluation.discard();

      throw error;
    }
  }
}
