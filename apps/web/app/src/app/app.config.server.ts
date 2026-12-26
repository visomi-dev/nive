import { TransferState, inject, mergeApplicationConfig, provideAppInitializer } from '@angular/core';
import { serverRenderedAccount } from '@nive/web-angular/app';
import { renderConfig } from '@nive/web-angular/server/render-config';

import { appConfig } from './app.config';
import { serverRoutes } from './app.routes.server';

export const config = mergeApplicationConfig(appConfig, renderConfig(serverRoutes), {
  providers: [provideAppInitializer(() => inject(TransferState).set(serverRenderedAccount, true))],
});
