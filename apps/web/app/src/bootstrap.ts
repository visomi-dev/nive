import { bootstrapApplication } from '@angular/platform-browser';

import { config } from './app/app.config.browser';
import { App } from './app/app';

void bootstrapApplication(App, config).catch(() => console.error('app.bootstrap_failed'));
