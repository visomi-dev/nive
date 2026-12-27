import { Service, inject } from '@angular/core';
import { Router } from '@angular/router';
import { DOCUMENT } from '@angular/common';

import { DocumentNavigation } from '../../shared/document-navigation';
import { SurfaceLinks } from '../../shared/surface-links';
import { webSurface } from '../../shared/web-surface';
import { Action } from '../shared/action';
import { AuthHttp } from '../shared/http';

import { Session } from './session';

type LogoutOptions = {
  clearFlowState?: () => void;
  checkSessionOnFailure?: boolean;
  queueBeforeReady?: boolean;
};

@Service({ autoProvided: false })
export class Logout {
  private readonly action = inject(Action);
  private readonly http = inject(AuthHttp);
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);
  private readonly documentNavigation = inject(DocumentNavigation);
  private readonly links = inject(SurfaceLinks);
  private readonly session = inject(Session);

  run({ clearFlowState, checkSessionOnFailure = false, queueBeforeReady = false }: LogoutOptions = {}): Promise<void> {
    return this.action.run(
      async () => {
        try {
          this.session.cancelOperations();

          await this.http.request('POST', '/logout', {});

          this.session.clear();
          clearFlowState?.();
        } catch (error) {
          if (!checkSessionOnFailure) {
            throw error;
          }

          await this.session.load(true);

          if (this.session.snapshot().access !== 'anonymous' || this.session.status() !== 'ready') {
            throw error;
          }
        }

        const view = this.document.defaultView;

        const externalSignIn = this.links.passkeyEntry() || webSurface(this.document) !== 'auth';

        if (view && externalSignIn && this.links.origin('auth')) {
          this.documentNavigation.start(this.links.signIn(null, true), { replace: true });

          return;
        }

        await this.router.navigate(['/auth/sign-in']);
      },
      { name: 'logout', queueBeforeReady },
    );
  }
}
