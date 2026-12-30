import { inject, mergeApplicationConfig } from '@angular/core';
import { ACCOUNT_STARTUP_ERROR, APP_DOCUMENT_LAYER, APP_NOTICE, APP_UPDATE_NOTICE } from '@nive/web-angular/app';
import { applicationConfig } from '@nive/web-angular/shared/application-config';
import { HomeOpening } from '@nive/web-vault/home/opening/home-opening';
import { HomeOpeningLayer } from '@nive/web-vault/home/opening/home-opening-layer';
import { PushPreferences } from '@nive/web-vault/notifications/push-preferences';
import { PushNotice } from '@nive/web-vault/notifications/push-notice/push-notice';

import { appRoutes } from './app.routes';
import { AppUpdateNotice } from './app-update-notice/app-update-notice';

export const appConfig = mergeApplicationConfig(applicationConfig(appRoutes), {
  providers: [
    { provide: APP_UPDATE_NOTICE, useValue: AppUpdateNotice },
    {
      provide: APP_NOTICE,
      useFactory: () => {
        inject(PushPreferences);

        return PushNotice;
      },
    },
    {
      provide: APP_DOCUMENT_LAYER,
      useFactory: () => ({ component: HomeOpeningLayer, coversNavigation: inject(HomeOpening).pending }),
    },
    {
      provide: ACCOUNT_STARTUP_ERROR,
      useValue: $localize`:@@accountStartupFailure:We couldn’t open your account page. Reload the page to try again.`,
    },
  ],
});
