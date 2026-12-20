import { mergeApplicationConfig } from '@angular/core';
import { renderConfig } from '@nive/web-angular/server/render-config';

import { appConfig } from './app.config';
import { serverRoutes } from './app.routes.server';

export const config = mergeApplicationConfig(appConfig, renderConfig(serverRoutes));
