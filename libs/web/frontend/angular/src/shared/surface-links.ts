import { DOCUMENT, Location } from '@angular/common';
import { REQUEST_CONTEXT, Service, inject } from '@angular/core';

import { webOrigin } from './web-surface';

export type WebSurface = 'site' | 'auth' | 'app' | 'vault';

@Service()
export class SurfaceLinks {
  private readonly document = inject(DOCUMENT);
  private readonly location = inject(Location);
  private readonly context = inject(REQUEST_CONTEXT, { optional: true }) as {
    siteOrigin?: string;
  } | null;

  href(surface: WebSurface, path: string): string {
    const local = this.location.prepareExternalUrl(path);
    const origin = this.context?.siteOrigin ?? webOrigin(this.document, 'site-origin') ?? '';
    const target = surface === 'site' ? local.replace(/^\/app(?=\/)/, '') : local;

    return origin + target;
  }

  signIn(returnTo?: string | null, signedOut = false): string {
    const query = new URLSearchParams(returnTo ? { returnTo } : {});

    if (signedOut) {
      query.set('signedOut', '1');

      return this.href('vault', `/passkey/sign-in?${query}`);
    }

    return this.href('auth', `/auth/sign-in${query.size ? `?${query}` : ''}`);
  }

  reauthenticate(returnTo: string): string {
    return this.href('auth', `/auth/reauthenticate?${new URLSearchParams({ returnTo })}`);
  }
}
