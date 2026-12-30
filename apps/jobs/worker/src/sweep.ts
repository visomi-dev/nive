import { cleanDocumentStorage } from '@nive/backend-assistant/documents';
import type { Database } from '@visomi-stack/backend-db';
import { createPrivateObjects } from '@visomi-stack/backend-shared';

export function workerSweep(reportFailure: () => void) {
  const assistant = sweepLoop(reportFailure);
  const documents = sweepLoop(reportFailure);

  return {
    async start(db: Database, documentsEnabled: boolean, sweepAssistant?: () => Promise<void>) {
      const objects = documentsEnabled ? createPrivateObjects(process.env) : undefined;

      if (documentsEnabled && !objects) {
        throw new Error('document_storage_configuration_invalid');
      }

      if (objects) {
        const sweepDocuments = async () => {
          const result = await cleanDocumentStorage(db, objects);

          if (result === 'retry') {
            reportFailure();
          }
        };

        void documents.start(() => sweepDocuments().catch(reportFailure));
      }

      if (sweepAssistant) {
        await assistant.start(sweepAssistant);
      }
    },
    stop() {
      return [assistant.stop(), documents.stop()];
    },
  };
}

function sweepLoop(reportFailure: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;

  return {
    async start(run: () => Promise<void>) {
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
