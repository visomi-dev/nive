import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, inject } from '@angular/core';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { getCombinedCredential } from '../../shared/passkey/combined-webauthn';

type Options = { operationId: string; challengeId: string; options: PublicKeyCredentialRequestOptionsJSON };

@Service({ autoProvided: false })
export class GooglePasskey {
  private readonly http = inject(AuthHttp);
  private readonly view = inject(DOCUMENT).defaultView;

  private readonly lifetime = new AbortController();
  private readonly cleanup = inject(DestroyRef).onDestroy(() => this.lifetime.abort());

  options(reference: { launchRef: string } | { operationId: string }): Promise<Options> {
    return this.http.request('POST', '/google/account/vault/options', reference, this.lifetime.signal);
  }

  async assert({ operationId, challengeId, options }: Options) {
    const signal = this.lifetime.signal;
    const { response, evaluation } = await getCombinedCredential(this.view!, options, signal);

    evaluation.discard();

    return this.http.request<{ completion: string }>(
      'POST',
      '/google/account/vault/verify',
      { operationId, challengeId, response },
      signal,
    );
  }
}
