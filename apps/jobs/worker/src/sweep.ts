import { cleanDocumentStorage } from '@nive/backend-assistant/documents';
import type { Database } from '@visomi-stack/backend-db';
import { createPrivateObjects } from '@visomi-stack/backend-shared';

export function workerSweep(reportFailure: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;

  return {
    async start(db: Database, documentsEnabled: boolean, sweepAssistant?: () => Promise<void>) {
      const objects = documentsEnabled ? createPrivateObjects(process.env) : undefined;

      if (documentsEnabled && !objects) {
        throw new Error('document_storage_configuration_invalid');
      }

      if (!objects && !sweepAssistant) {
        return;
      }

      async function sweepDocuments() {
        if (!objects) {
          return;
        }

        const result = await cleanDocumentStorage(db, objects);

        if (result === 'retry') {
          reportFailure();
        }
      }

      async function run() {
        const results = await Promise.allSettled([sweepAssistant?.(), sweepDocuments().catch(reportFailure)]);

        if (results.some(({ status }) => status === 'rejected')) {
          throw new Error('worker_sweep_failed');
        }
      }

      function schedule() {
        if (stopped) {
          return;
        }

        timer = setTimeout(() => {
          running = run().catch(reportFailure).finally(schedule);
        }, 2_000);
      }

      running = run();

      await running;

      schedule();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);

      return running;
    },
  };
}
