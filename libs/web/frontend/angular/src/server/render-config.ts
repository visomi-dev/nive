import { provideHttpClient, withInterceptors } from '@angular/common/http';
import type { ApplicationConfig } from '@angular/core';
import { ErrorHandler } from '@angular/core';
import { provideServerRendering, withRoutes, type ServerRoute } from '@angular/ssr';

import { Session } from '../auth/session/session';
import { ServerSession } from '../auth/session/server-session';
import { authInterceptor } from '../auth/session/interceptor';
import { ServerErrors } from '../observability/server-errors';

export function renderConfig(serverRoutes: ServerRoute[]): ApplicationConfig {
  return {
    providers: [
      provideServerRendering(withRoutes(serverRoutes)),
      ServerSession,
      { provide: Session, useExisting: ServerSession },
      ServerErrors,
      { provide: ErrorHandler, useExisting: ServerErrors },
      provideHttpClient(withInterceptors([authInterceptor])),
    ],
  };
}
