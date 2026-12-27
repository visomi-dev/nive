import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, inject } from '@angular/core';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { getCombinedCredential } from '../../shared/passkey/combined-webauthn';

type Launch = { operationId: string; action: string; kind?: 'browser' | 'local-agent'; returnTo: string };
type AssertionOptions = {
  operationId: string;
  challengeId: string;
  options: PublicKeyCredentialRequestOptionsJSON;
};

@Service({ autoProvided: false })
export class VaultChangeProof {
  private readonly http = inject(AuthHttp);
  private readonly view = inject(DOCUMENT).defaultView;

  private readonly lifetime = new AbortController();

  private readonly cleanup = inject(DestroyRef).onDestroy(() => this.lifetime.abort());

  launch(launchRef: string): Promise<Launch> {
    return this.http.request('POST', '/change-proof/vault/launch', { launchRef }, this.lifetime.signal);
  }

  async confirm(launchRef: string) {
    const options = await this.options({ launchRef });

    return this.assert(options);
  }

  options(reference: { launchRef: string } | { operationId: string }): Promise<AssertionOptions> {
    return this.http.request('POST', '/change-proof/vault/options', reference, this.lifetime.signal);
  }

  async assert({ operationId, challengeId, options }: AssertionOptions) {
    const { response, evaluation } = await getCombinedCredential(this.view!, options, this.lifetime.signal);

    evaluation.discard();

    return this.http.request<{ returnTo: string }>(
      'POST',
      '/change-proof/vault/verify',
      { operationId, challengeId, response },
      this.lifetime.signal,
    );
  }
}
