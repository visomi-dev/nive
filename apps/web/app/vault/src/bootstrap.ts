import { bootstrapApplication } from '@angular/platform-browser';
import { App } from '@nive/web-angular/app';

import { config } from './app/app.config.browser';
import { retireIndexedDb, retireWebStorage } from './app/shared/storage/local-data';

retireWebStorage(window);
void bootstrapApplication(App, config).catch(() => console.error('app.bootstrap_failed'));
void retireIndexedDb(window);
