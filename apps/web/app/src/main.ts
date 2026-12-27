import { captureChangeFragment } from '@nive/web-angular/auth/shared/change-proof/fragment';
import { config } from 'zod/v4/core';

captureChangeFragment(window);

// Configure Zod before lazy application modules construct schemas and probe for eval.
config({ jitless: true });

void import('./bootstrap');
