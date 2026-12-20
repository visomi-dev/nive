import { provideHttpClient, withInterceptors } from '@angular/common/http';
import type { ApplicationConfig } from '@angular/core';
import { ErrorHandler, mergeApplicationConfig } from '@angular/core';
import { provideServerRendering, withRoutes } from '@angular/ssr';
import { Session } from '@nive/web-angular/auth/session/session';
import { ServerSession } from '@nive/web-angular/auth/session/server-session';
import { authInterceptor } from '@nive/web-angular/auth/session/interceptor';
import { ServerErrors } from '@nive/web-angular/observability/server-errors';

import { serverRoutes } from './app.routes.server';
import { appConfig } from './app.config';

const serverConfig: ApplicationConfig = {
  providers: [
    provideServerRendering(withRoutes(serverRoutes)),
    ServerSession,
    { provide: Session, useExisting: ServerSession },
    ServerErrors,
    { provide: ErrorHandler, useExisting: ServerErrors },
    provideHttpClient(withInterceptors([authInterceptor])),
  ],
};

export const config = mergeApplicationConfig(appConfig, serverConfig);
