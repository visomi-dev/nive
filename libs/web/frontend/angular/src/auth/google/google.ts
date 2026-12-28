import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';

import type { ChangeProofRef } from '../shared/change-proof/change-proof';
import { AuthHttp } from '../shared/http';
import type { Factor, FactorPending, Pending, SessionView, SessionResult } from '../session/models';

export type GoogleAccountPending = Pending & {
  factor: 'account';
  methods: { passkey: boolean; password: boolean };
};
export type GooglePending = (Pending & { factor: 'email' }) | GoogleAccountPending;
export type GoogleResult = SessionView | GooglePending;
export type GoogleEntry = 'sign-up' | 'sign-in' | 'other-sign-up' | 'other-sign-in';
export type GoogleIntent = 'login' | 'link' | 'reauth';
export type GooglePasskeyLaunch = { flowId: string; launchRef: string; verifier: string; returnTo: string | null };

@Service({ autoProvided: false })
export class Google {
  private readonly document = inject(DOCUMENT);
  private readonly http = inject(AuthHttp);

  async redirect(
    intent: GoogleIntent,
    returnTo: string | null,
    entry: GoogleEntry,
    proof?: ChangeProofRef,
    requireEmail?: boolean,
  ): Promise<void> {
    const view = this.document.defaultView;

    if (!view) {
      throw new Error('browser_required');
    }

    const { authorizationUrl } = await this.http.request<{ authorizationUrl: string }>('POST', '/google/start', {
      intent,
      entry,
      ...(returnTo && { returnTo }),
      ...(proof && { proof }),
      ...(requireEmail && { requireEmail }),
    });
    const target = new URL(authorizationUrl);

    if (target.origin !== 'https://accounts.google.com' || target.pathname !== '/o/oauth2/v2/auth') {
      throw new Error('google_unavailable');
    }

    view.location.assign(target.href);
  }

  pending(): Promise<{ pending: (GooglePending & { entry: GoogleEntry | 'security' | 'reauthenticate' }) | null }> {
    return this.http.request('POST', '/google/pending', {});
  }

  verify(flowId: string, code: string): Promise<SessionView | GoogleAccountPending> {
    return this.http.request('POST', '/google/email/verify', { flowId, code });
  }

  unlink(id: string, proof: ChangeProofRef): Promise<SessionResult | null> {
    return this.http.request('DELETE', `/google/${encodeURIComponent(id)}`, { proof });
  }

  startAccountPasskey(flowId: string, verifier: string): Promise<{ launchRef: string }> {
    return this.http.request('POST', '/google/account/passkey/start', { flowId, verifier });
  }

  completeAccountPasskey(flowId: string, verifier: string, completion: string): Promise<SessionView> {
    return this.http.request('POST', '/google/account/passkey/complete', { flowId, verifier, completion });
  }

  startAccountPassword(flowId: string, password: string): Promise<FactorPending> {
    return this.http.request('POST', '/google/account/password/start', { flowId, password });
  }

  verifyAccountPassword(flowId: string, factor: Factor): Promise<SessionView> {
    return this.http.request('POST', '/google/account/password/verify', { flowId, factor });
  }

  cancelAccountConfirmation(flowId: string): Promise<{ cancelled: true }> {
    return this.http.request('POST', '/google/account/cancel', { flowId });
  }
}
