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

import { mainVaultOrigin } from './shared/vault/custody-migration';
import { appConfig } from './app.config';
import { authInterceptor } from './auth/session/interceptor';
import { BrowserRealtimeSession } from './auth/session/browser-realtime-session';
import { BrowserSession } from './auth/session/browser-session';
import { Session } from './auth/session/session';
import { BrowserErrors } from './observability/browser-errors';

const vault = typeof document !== 'undefined' && Boolean(mainVaultOrigin(document));
const baseHref = /^\/app\/(en|es)\//.exec(globalThis.location?.pathname ?? '')?.[0] ?? '/app/';

const browserConfig: ApplicationConfig = {
  providers: [
    BrowserSession,
    { provide: Session, useExisting: BrowserSession },
    BrowserRealtimeSession,
    BrowserErrors,
    { provide: ErrorHandler, useExisting: BrowserErrors },
    provideBrowserGlobalErrorListeners(),
    ...(vault ? [{ provide: APP_BASE_HREF, useValue: baseHref }] : []),
    provideHttpClient(withInterceptors([authInterceptor])),
    provideServiceWorker(vault ? `${baseHref}app-shell-worker.js` : 'app-shell-worker.js', {
      enabled: !isDevMode(),
      registrationStrategy: 'registerImmediately',
      updateViaCache: 'none',
    }),
  ],
};

export const config = mergeApplicationConfig(appConfig, browserConfig);
