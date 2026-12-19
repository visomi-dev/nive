import { DOCUMENT, Location } from '@angular/common';
import { REQUEST_CONTEXT, Service, inject } from '@angular/core';

import { webOrigin } from './web-surface';

export type WebSurface = 'site' | 'auth' | 'app' | 'vault' | 'legacy';

@Service()
export class SurfaceLinks {
  private readonly document = inject(DOCUMENT);
  private readonly location = inject(Location);
  private readonly context = inject(REQUEST_CONTEXT, { optional: true }) as {
    origins?: Partial<Record<WebSurface, string>>;
  } | null;

  origin(surface: WebSurface): string | undefined {
    return this.context?.origins?.[surface] ?? webOrigin(this.document, `${surface}-origin`);
  }

  href(surface: WebSurface, path: string): string {
    return (this.origin(surface) ?? '') + this.location.prepareExternalUrl(path);
  }

  reauthenticate(returnTo: string): string {
    return this.href('auth', `/auth/reauthenticate?${new URLSearchParams({ returnTo })}`);
  }
}
