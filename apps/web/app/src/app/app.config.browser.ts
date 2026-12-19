import { APP_BASE_HREF } from '@angular/common';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import {
  ErrorHandler,
  isDevMode,
  mergeApplicationConfig,
  provideBrowserGlobalErrorListeners,
  type ApplicationConfig,
} from '@angular/core';
import { provideServiceWorker } from '@angular/service-worker';

import { webSurface } from './shared/web-surface';
import { appConfig } from './app.config';
import { authInterceptor } from './auth/session/interceptor';
import { BrowserRealtimeSession } from './auth/session/browser-realtime-session';
import { BrowserSession } from './auth/session/browser-session';
import { Session } from './auth/session/session';
import { BrowserErrors } from './observability/browser-errors';

const surface = typeof document === 'undefined' ? undefined : webSurface(document);
const baseHref = /^\/(en|es)\//.exec(globalThis.location?.pathname ?? '')?.[0] ?? '/';

const browserConfig: ApplicationConfig = {
  providers: [
    BrowserSession,
    { provide: Session, useExisting: BrowserSession },
    BrowserRealtimeSession,
    BrowserErrors,
    { provide: ErrorHandler, useExisting: BrowserErrors },
    provideBrowserGlobalErrorListeners(),
    ...(surface ? [{ provide: APP_BASE_HREF, useValue: baseHref }] : []),
    provideHttpClient(withInterceptors([authInterceptor])),
    provideServiceWorker(surface === 'vault' ? `${baseHref}app-shell-worker.js` : 'app-shell-worker.js', {
      enabled: !isDevMode() && surface !== 'auth',
      registrationStrategy: 'registerImmediately',
      updateViaCache: 'none',
    }),
  ],
};

export const config = mergeApplicationConfig(appConfig, browserConfig);
