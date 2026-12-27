import { inject, type ApplicationConfig } from '@angular/core';
import { provideClientHydration, withI18nSupport, withHttpTransferCacheOptions } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { APP_DOCUMENT_LAYER } from '@nive/web-angular/app';

import { appRoutes } from './app.routes';
import { HomeOpening } from './home/opening/home-opening';
import { HomeOpeningLayer } from './home/opening/home-opening-layer';

export const appConfig: ApplicationConfig = {
  providers: [
    provideClientHydration(
      withI18nSupport(),
      withHttpTransferCacheOptions({
        filter: (request) => !/\/(?:auth|example)\//.test(request.url),
      }),
    ),
    provideRouter(appRoutes),
    {
      provide: APP_DOCUMENT_LAYER,
      useFactory: () => ({ component: HomeOpeningLayer, coversNavigation: inject(HomeOpening).pending }),
    },
  ],
};
