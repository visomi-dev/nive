import { runAssistantJob, AssistantJobStore } from '@nive/backend-assistant';
import { createDatabase } from '@visomi-stack/backend-db';

const database = createDatabase(process.env.DATABASE_URL ?? '');
const store = new AssistantJobStore(database.db);

void runAssistantJob(
  store,
  async ({ nextStep, recordStep, reserveUsage }) => {
    const reserved = await reserveUsage(1, 100);

    if (reserved) {
      await recordStep(nextStep);
    }

    return new Promise(() => undefined);
  },
  process.argv[2],
).catch(() => {
  process.exit(1);
});
