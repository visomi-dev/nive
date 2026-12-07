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

import { BrowserTelemetry, measureFlow } from '../../observability/browser-telemetry';
import { AuthHttp } from '../shared/http';
import { Session } from '../session/session';
import type { Pending, SessionView } from '../session/models';

export type Passkey = {
  id: string;
  label: string;
  labelIsCustom?: boolean | null;
  providerName?: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  backupEligible: boolean;
  backupState: boolean;
};

export function listVaultPasskeyIds(http: AuthHttp, signal: AbortSignal): Promise<{ credentialIds: string[] }> {
  return http.request('GET', '/passkeys/vault-credentials', undefined, signal);
}

@Service({ autoProvided: false })
export class Passkeys {
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });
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

    const response = await startRegistration({ optionsJSON: options.options });

    signal.throwIfAborted();

    delete response.clientExtensionResults.prf;

    return this.http.request(
      'POST',
      '/passkeys/registration/verify',
      { challengeId: options.challengeId, response },
      signal,
    );
  }

  async authenticate(conditional = false, signIn = false): Promise<SessionView> {
    if (signIn && !conditional) {
      return measureFlow(this.telemetry, 'signin_passkey', () => this.authenticate());
    }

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

    const response = await startAuthentication({ optionsJSON: options.options, useBrowserAutofill: conditional });

    signal.throwIfAborted();

    const verify = () =>
      this.http.request<SessionView>(
        'POST',
        '/passkeys/authentication/verify',
        { challengeId: options.challengeId, response },
        signal,
      );
    // A passive autofill prompt becomes an attempt once a credential is selected.
    const result = await (conditional ? measureFlow(this.telemetry, 'signin_passkey', verify) : verify());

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
