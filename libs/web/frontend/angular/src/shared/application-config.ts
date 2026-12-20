import { type ApplicationConfig } from '@angular/core';
import { provideClientHydration, withI18nSupport, withHttpTransferCacheOptions } from '@angular/platform-browser';
import { provideRouter, type Routes } from '@angular/router';

export function applicationConfig(routes: Routes): ApplicationConfig {
  return {
    providers: [
      provideClientHydration(
        withI18nSupport(),
        withHttpTransferCacheOptions({
          filter: (request) => !/\/(?:auth|example)\//.test(request.url),
        }),
      ),
      provideRouter(routes),
    ],
  };
}
