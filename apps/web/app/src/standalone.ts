import { startStandalone } from '@nive/web-angular/server/standalone';

import { createApp } from './server';

startStandalone(createApp, 4201);
