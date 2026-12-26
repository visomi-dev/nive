import { DOCUMENT, Location } from '@angular/common';
import { REQUEST_CONTEXT, Service, inject } from '@angular/core';

import { webOrigin, webSurface } from './web-surface';

export type WebSurface = 'site' | 'auth' | 'app' | 'vault';

@Service()
export class SurfaceLinks {
  private readonly document = inject(DOCUMENT);
  private readonly location = inject(Location);
  private readonly context = inject(REQUEST_CONTEXT, { optional: true }) as {
    surface?: WebSurface;
    passkeyEntry?: boolean;
    origins?: Partial<Record<WebSurface, string>>;
  } | null;

  surface(): string | undefined {
    return this.context?.surface ?? webSurface(this.document);
  }

  origin(surface: WebSurface): string | undefined {
    return this.context?.origins?.[surface] ?? webOrigin(this.document, `${surface}-origin`);
  }

  href(surface: WebSurface, path: string): string {
    return (this.origin(surface) ?? '') + this.location.prepareExternalUrl(path);
  }

  passkeyEntry(): boolean {
    return this.context?.passkeyEntry ?? webOrigin(this.document, 'passkey-entry') === 'enabled';
  }

  signIn(returnTo?: string | null, signedOut = false): string {
    const query = new URLSearchParams(returnTo ? { returnTo } : {});

    // The auth entry can resume an auth session that the other hosts cannot read yet.
    if (this.passkeyEntry() && signedOut) {
      query.set('signedOut', '1');

      return this.href('vault', `/passkey/sign-in?${query}`);
    }

    return this.href('auth', `/auth/sign-in${query.size ? `?${query}` : ''}`);
  }

  reauthenticate(returnTo: string): string {
    return this.href('auth', `/auth/reauthenticate?${new URLSearchParams({ returnTo })}`);
  }
}
