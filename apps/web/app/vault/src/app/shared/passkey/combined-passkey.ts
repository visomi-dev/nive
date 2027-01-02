import { Service, inject } from '@angular/core';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Session } from '@nive/web-angular/auth/session/session';
import type { Factor, FactorPending, Pending, SessionView } from '@nive/web-angular/auth/session/models';
import type { VaultPrfUses } from '@visomi-stack/web-frontend-db';
import { vaultProductHeader, vaultProductProtocol } from '@visomi-stack/shared-db';

import { createCombinedCredential, getCombinedCredential, type registrationFields } from './combined-webauthn';

type Options<T> = { challengeId: string; options: T };
export type CombinedRegistration = { challengeId: string; response: ReturnType<typeof registrationFields> };

const endpoint = '/passkeys/combined';
const first = '/passkeys/change';

@Service({ autoProvided: false })
export class CombinedPasskey {
  private readonly http = inject(AuthHttp);
  private readonly session = inject(Session);

  async create(view: Window, email: string, signal: AbortSignal) {
    const { challengeId, options } = await this.http.request<Options<PublicKeyCredentialCreationOptionsJSON>>(
      'POST',
      `${endpoint}/registration/options`,
      { email },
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

  startFirst(signal: AbortSignal) {
    return this.http.request<FactorPending>('POST', `${first}/start`, {}, signal);
  }

  firstOptions(flowId: string, factor: Factor, signal: AbortSignal) {
    return this.http.request<Options<PublicKeyCredentialCreationOptionsJSON>>(
      'POST',
      `${first}/registration/options`,
      { flowId, factor },
      signal,
    );
  }

  async registerFirst(
    view: Window,
    { challengeId, options }: Options<PublicKeyCredentialCreationOptionsJSON>,
    signal: AbortSignal,
  ) {
    const { response, evaluation } = await createCombinedCredential(view, options, signal);

    evaluation.discard();

    await this.http.request<SessionView>('POST', `${first}/registration/verify`, { challengeId, response }, signal);
  }

  replace<T>(step: string, body: object, signal: AbortSignal): Promise<T> {
    return this.http.request<T>('POST', `${first}/replace/${step}`, body, signal, {
      [vaultProductHeader]: vaultProductProtocol,
    });
  }

  async replacementProofs(signal: AbortSignal) {
    const { replacementProofs } = await this.http.request<{ replacementProofs: { email: boolean; totp: boolean } }>(
      'GET',
      '/methods',
      undefined,
      signal,
    );

    return replacementProofs;
  }

  async authenticate(
    view: Window,
    signal: AbortSignal,
    {
      only,
      accountOnly,
      intent,
      accepted,
    }: {
      only?: string;
      accountOnly?: boolean;
      intent?: string;
      accepted?: () => void;
    },
  ) {
    const path = intent ? 'step-up' : 'authentication';
    const { challengeId, options } = await this.http.request<Options<PublicKeyCredentialRequestOptionsJSON>>(
      'POST',
      `${endpoint}/${path}/options`,
      intent ? { intent } : { ...(only && this.session.snapshot().authenticated && { credentialId: only }) },
      signal,
    );
    let uses: VaultPrfUses | undefined;

    if (!accountOnly && !intent) {
      uses = only ? ['personal'] : ['personal', 'household'];
    }

    const { response, evaluation } = await getCombinedCredential(view, options, signal, uses, { only, accepted });

    try {
      await this.http.request<SessionView>(
        'POST',
        `${endpoint}/${path}/verify`,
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
