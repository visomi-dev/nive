import { APP_BASE_HREF } from '@angular/common';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { ErrorHandler, provideBrowserGlobalErrorListeners, type ApplicationConfig } from '@angular/core';

import { authInterceptor } from '../auth/session/interceptor';
import { BrowserSession } from '../auth/session/browser-session';
import { Session } from '../auth/session/session';
import { BrowserErrors } from '../observability/browser-errors';

import { webSurface } from './web-surface';

const surface = typeof document === 'undefined' ? undefined : webSurface(document);
const baseHref = /^\/(en|es)\//.exec(globalThis.location?.pathname ?? '')?.[0] ?? '/';

export const browserConfig: ApplicationConfig = {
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
