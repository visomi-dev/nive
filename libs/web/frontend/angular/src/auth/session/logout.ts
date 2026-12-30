import { InjectionToken, Service, inject } from '@angular/core';

import { DocumentNavigation } from '../../shared/document-navigation';
import { SurfaceLinks } from '../../shared/surface-links';
import { Action } from '../shared/action';
import { AuthHttp } from '../shared/http';

import { Session } from './session';

export const LOGOUT_CLEANUP = new InjectionToken<() => void>('Browser sign-out cleanup');

type LogoutOptions = {
  clearFlowState?: () => void;
  checkSessionOnFailure?: boolean;
  queueBeforeReady?: boolean;
};

@Service({ autoProvided: false })
export class Logout {
  private readonly action = inject(Action);
  private readonly http = inject(AuthHttp);
  private readonly documentNavigation = inject(DocumentNavigation);
  private readonly links = inject(SurfaceLinks);
  private readonly session = inject(Session);
  private readonly cleanup = inject(LOGOUT_CLEANUP, { optional: true });

  run({ clearFlowState, checkSessionOnFailure = false, queueBeforeReady = false }: LogoutOptions = {}): Promise<void> {
    return this.action.run(
      async () => {
        try {
          this.cleanup?.();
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

        this.documentNavigation.start(this.links.signIn(null, true), { replace: true });
      },
      { name: 'logout', queueBeforeReady },
    );
  }
}
