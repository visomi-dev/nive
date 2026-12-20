import { mergeApplicationConfig } from '@angular/core';
import { browserConfig } from '@nive/web-angular/shared/browser-config';

import { appConfig } from './app.config';

export const config = mergeApplicationConfig(appConfig, browserConfig);
