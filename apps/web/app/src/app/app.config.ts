import { mergeApplicationConfig } from '@angular/core';
import { ACCOUNT_STARTUP_ERROR } from '@nive/web-angular/app';
import { applicationConfig } from '@nive/web-angular/shared/application-config';

import { appRoutes } from './app.routes';

export const appConfig = mergeApplicationConfig(applicationConfig(appRoutes), {
  providers: [
    {
      provide: ACCOUNT_STARTUP_ERROR,
      useValue: $localize`:@@accountStartupFailure:We couldn’t open your account page. Reload the page to try again.`,
    },
  ],
});
