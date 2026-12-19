import { bootstrapApplication } from '@angular/platform-browser';
import { App } from '@nive/web-angular/app';

import { config } from './app/app.config.browser';

void bootstrapApplication(App, config).catch(() => console.error('app.bootstrap_failed'));
