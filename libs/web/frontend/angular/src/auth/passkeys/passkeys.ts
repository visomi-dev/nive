import { DestroyRef, Service, inject } from '@angular/core';
import {
  startAuthentication,
  startRegistration,
  browserSupportsWebAuthn,
  browserSupportsWebAuthnAutofill,
  WebAuthnAbortService,
  type PublicKeyCredentialRequestOptionsJSON,
  type PublicKeyCredentialCreationOptionsJSON,
} from '@simplewebauthn/browser';

import { AuthHttp } from '../shared/http';
import { Session } from '../session/session';
import type { Pending, SessionView } from '../session/models';

export type Passkey = {
  id: string;
  combined?: true;
  label: string;
  labelIsCustom?: boolean | null;
  providerName?: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  backupEligible: boolean;
  backupState: boolean;
};

@Service({ autoProvided: false })
export class Passkeys {
  private readonly http = inject(AuthHttp);
  private readonly destroyRef = inject(DestroyRef);
  private readonly session = inject(Session);

  private readonly cleanup = this.destroyRef.onDestroy(() => this.cancel());

  private controller: AbortController | null = null;

  cancel(): void {
    this.controller?.abort();
    this.controller = null;
    WebAuthnAbortService.cancelCeremony();
  }

  async register(email?: string): Promise<SessionView & Partial<Pending>> {
    const signal = this.begin();

    if (!browserSupportsWebAuthn()) {
      throw new Error('passkey_unavailable');
    }

    const options = await this.http.request<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }>(
      'POST',
      '/passkeys/registration/options',
      email ? { email } : {},
      signal,
    );

    signal.throwIfAborted();

    const { extensions: _extensions, ...optionsJSON } = options.options;
    const { id, rawId, type, response } = await startRegistration({ optionsJSON });

    signal.throwIfAborted();

    return this.http.request(
      'POST',
      '/passkeys/registration/verify',
      {
        challengeId: options.challengeId,
        response: {
          id,
          rawId,
          type,
          clientExtensionResults: {},
          response: {
            clientDataJSON: response?.clientDataJSON,
            attestationObject: response?.attestationObject,
            transports: response?.transports,
          },
        },
      },
      signal,
    );
  }

  async authenticate(conditional = false): Promise<SessionView> {
    return this.authenticateWithPasskey(conditional);
  }

  list(): Promise<{ credentials: Passkey[] }> {
    return this.http.request('GET', '/passkeys');
  }

  rename(id: string, label: string): Promise<void> {
    return this.http.request('PATCH', `/passkeys/${encodeURIComponent(id)}`, { label });
  }

  revoke(id: string): Promise<void> {
    return this.http.request('DELETE', `/passkeys/${encodeURIComponent(id)}`);
  }

  private async authenticateWithPasskey(conditional: boolean): Promise<SessionView> {
    const signal = this.begin();

    if (!browserSupportsWebAuthn()) {
      throw new Error('passkey_unavailable');
    }

    let autofill = true;

    if (conditional) {
      const supported = await browserSupportsWebAuthnAutofill();

      autofill = supported;
    }

    if (!autofill) {
      throw new DOMException('Unavailable', 'AbortError');
    }

    signal.throwIfAborted();

    const options = await this.http.request<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }>(
      'POST',
      '/passkeys/authentication/options',
      {},
      signal,
    );

    signal.throwIfAborted();

    const { extensions: _extensions, ...optionsJSON } = options.options;
    const { id, rawId, type, response } = await startAuthentication({ optionsJSON, useBrowserAutofill: conditional });

    signal.throwIfAborted();

    const verify = () =>
      this.http.request<SessionView>(
        'POST',
        '/passkeys/authentication/verify',
        {
          challengeId: options.challengeId,
          response: {
            id,
            rawId,
            type,
            clientExtensionResults: {},
            response: {
              clientDataJSON: response?.clientDataJSON,
              authenticatorData: response?.authenticatorData,
              signature: response?.signature,
              userHandle: response?.userHandle,
            },
          },
        },
        signal,
      );
    const result = await verify();

    signal.throwIfAborted();

    return result;
  }

  private begin(): AbortSignal {
    this.cancel();
    const cancellation = this.session.cancellation();
    const controller = new AbortController();

    cancellation.throwIfAborted();
    this.controller = controller;
    cancellation.addEventListener('abort', () => this.cancel(), { once: true, signal: controller.signal });

    return controller.signal;
  }
}
