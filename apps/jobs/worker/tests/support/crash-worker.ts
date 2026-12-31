import { randomUUID } from 'node:crypto';

import { runAssistantJob, AssistantJobStore } from '@nive/backend-assistant';
import { createDatabase } from '@visomi-stack/backend-db';

import { inventedBudget, maximum } from './assistant-budget';

const database = createDatabase(process.env.DATABASE_URL ?? '');
const store = new AssistantJobStore(database.db, inventedBudget);

void runAssistantJob(
  store,
  async ({ nextStep, recordStep, authorizeModelCall }) => {
    const reserved = await authorizeModelCall(randomUUID(), maximum(100));

    if (reserved === 'authorized') {
      await recordStep(nextStep);
    }

    return new Promise(() => undefined);
  },
  process.argv[2],
).catch(() => {
  process.exit(1);
});
