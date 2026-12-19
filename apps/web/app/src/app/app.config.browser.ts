import { APP_BASE_HREF } from '@angular/common';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import {
  ErrorHandler,
  mergeApplicationConfig,
  provideBrowserGlobalErrorListeners,
  type ApplicationConfig,
} from '@angular/core';
import { webSurface } from '@nive/web-angular/shared/web-surface';
import { authInterceptor } from '@nive/web-angular/auth/session/interceptor';
import { BrowserSession } from '@nive/web-angular/auth/session/browser-session';
import { Session } from '@nive/web-angular/auth/session/session';
import { BrowserErrors } from '@nive/web-angular/observability/browser-errors';

import { appConfig } from './app.config';

const surface = typeof document === 'undefined' ? undefined : webSurface(document);
const baseHref = /^\/(en|es)\//.exec(globalThis.location?.pathname ?? '')?.[0] ?? '/';

const browserConfig: ApplicationConfig = {
  providers: [
    BrowserSession,
    { provide: Session, useExisting: BrowserSession },
    BrowserErrors,
    { provide: ErrorHandler, useExisting: BrowserErrors },
    provideBrowserGlobalErrorListeners(),
    ...(surface ? [{ provide: APP_BASE_HREF, useValue: baseHref }] : []),
    provideHttpClient(withInterceptors([authInterceptor])),
  ],
};

export const config = mergeApplicationConfig(appConfig, browserConfig);
