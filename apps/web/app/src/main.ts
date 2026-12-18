import { config } from 'zod/v4/core';

// Configure Zod before lazy application modules construct schemas and probe for eval.
config({ jitless: true });

void import('./bootstrap');
