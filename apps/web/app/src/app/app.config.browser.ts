import { APP_BASE_HREF } from '@angular/common';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import {
  ErrorHandler,
  inject,
  isDevMode,
  mergeApplicationConfig,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
  type ApplicationConfig,
} from '@angular/core';
import { provideServiceWorker } from '@angular/service-worker';
import { authInterceptor } from '@nive/web-angular/auth/session/interceptor';
import { BrowserSession, OFFLINE_ELIGIBILITY_KEY } from '@nive/web-angular/auth/session/browser-session';
import { offlineEligibilityKey } from '@nive/web-angular/auth/session/offline-eligibility';
import { LOGOUT_CLEANUP } from '@nive/web-angular/auth/session/logout';
import { Session } from '@nive/web-angular/auth/session/session';
import { SESSION_NOTICES } from '@nive/web-angular/auth/session/session-notices';
import { PushPreferences } from '@nive/web-vault/notifications/push-preferences';
import { BrowserRealtimeSession } from '@nive/web-vault/shared/realtime/browser-realtime-session';
import { vaultRequestFence } from '@nive/web-vault/shared/db/http';
import { vaultStorageKey } from '@nive/web-vault/shared/storage/local-data';

import { appConfig } from './app.config';
import { AppUpdates, UpdateBrowserErrors } from './app-update-notice/app-updates';

const baseHref = /^\/app\/(en|es)\//.exec(globalThis.location?.pathname ?? '')?.[0] ?? '/app/en/';

const browserConfig: ApplicationConfig = {
  providers: [
    BrowserSession,
    {
      provide: LOGOUT_CLEANUP,
      useFactory: () => {
        const push = inject(PushPreferences);

        return () => push.unsubscribeOnLogout();
      },
    },
    { provide: OFFLINE_ELIGIBILITY_KEY, useValue: vaultStorageKey(offlineEligibilityKey) },
    { provide: Session, useExisting: BrowserSession },
    BrowserRealtimeSession,
    { provide: SESSION_NOTICES, useExisting: BrowserRealtimeSession },
    UpdateBrowserErrors,
    { provide: ErrorHandler, useExisting: UpdateBrowserErrors },
    provideAppInitializer(() => {
      inject(AppUpdates);
    }),
    provideBrowserGlobalErrorListeners(),
    { provide: APP_BASE_HREF, useValue: baseHref },
    provideHttpClient(withInterceptors([authInterceptor, vaultRequestFence])),
    provideServiceWorker(`${baseHref}app-shell-worker.js`, {
      enabled: !isDevMode(),
      scope: baseHref,
      registrationStrategy: 'registerImmediately',
      updateViaCache: 'none',
    }),
  ],
};

export const config = mergeApplicationConfig(appConfig, browserConfig);
