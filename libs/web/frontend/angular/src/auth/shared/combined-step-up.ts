import { DOCUMENT } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Service, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { DocumentNavigation } from '../../shared/document-navigation';
import { SurfaceLinks } from '../../shared/surface-links';
import { Session } from '../session/session';

@Service()
export class CombinedStepUp {
  private readonly http = inject(HttpClient);
  private readonly session = inject(Session);
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly documentNavigation = inject(DocumentNavigation);
  private readonly links = inject(SurfaceLinks);

  async start(returnTo: string, target: 'vault' | 'app'): Promise<boolean> {
    const view = this.view;

    if (!view || !this.links.origin('vault')) {
      return false;
    }

    await this.session.token();

    const { intent } = await firstValueFrom(
      this.http.post<{ intent?: string }>('/api/auth/handoff/step-up', { target }, { transferCache: false }),
    );

    if (!intent) {
      return false;
    }

    const query = new URLSearchParams({ returnTo, to: target });

    return this.documentNavigation.start(this.links.href('vault', `/passkey/sign-in?${query}#${intent}`));
  }
}
