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
import { webSurface } from '@nive/web-angular/shared/web-surface';
import { authInterceptor } from '@nive/web-angular/auth/session/interceptor';
import { SESSION_NOTICES } from '@nive/web-angular/auth/session/session-notices';
import { BrowserSession, OFFLINE_ELIGIBILITY_KEY } from '@nive/web-angular/auth/session/browser-session';
import { offlineEligibilityKey } from '@nive/web-angular/auth/session/offline-eligibility';
import { Session } from '@nive/web-angular/auth/session/session';
import { BrowserErrors } from '@nive/web-angular/observability/browser-errors';

import { BrowserRealtimeSession } from './shared/realtime/browser-realtime-session';
import { vaultRequestFence } from './shared/db/http';
import { vaultStorageKey } from './shared/storage/local-data';
import { appConfig } from './app.config';

const surface = typeof document === 'undefined' ? undefined : webSurface(document);
const baseHref = /^\/(en|es)\//.exec(globalThis.location?.pathname ?? '')?.[0] ?? '/';

const browserConfig: ApplicationConfig = {
  providers: [
    BrowserSession,
    { provide: OFFLINE_ELIGIBILITY_KEY, useValue: vaultStorageKey(offlineEligibilityKey) },
    { provide: Session, useExisting: BrowserSession },
    BrowserRealtimeSession,
    { provide: SESSION_NOTICES, useExisting: BrowserRealtimeSession },
    BrowserErrors,
    { provide: ErrorHandler, useExisting: BrowserErrors },
    provideBrowserGlobalErrorListeners(),
    ...(surface ? [{ provide: APP_BASE_HREF, useValue: baseHref }] : []),
    provideHttpClient(withInterceptors([authInterceptor, vaultRequestFence])),
    provideServiceWorker(surface === 'vault' ? `${baseHref}app-shell-worker.js` : 'app-shell-worker.js', {
      enabled: !isDevMode() && surface !== 'auth',
      registrationStrategy: 'registerImmediately',
      updateViaCache: 'none',
    }),
  ],
};

export const config = mergeApplicationConfig(appConfig, browserConfig);
