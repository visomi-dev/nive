import { spawn } from 'node:child_process';
import { buffer } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';

import { documentsForJob, type JobHandler } from '@nive/backend-assistant';
import { assistantSchema, createDatabase } from '@visomi-stack/backend-db';
import { createPrivateObjects } from '@visomi-stack/backend-shared';
import { createTelemetryOptions } from '@visomi-stack/dev-testing/telemetry';
import { initializeObservability } from '@visomi-stack/web-backend-shared';
import { eq } from 'drizzle-orm';

import { assistantChildLaunch, runChildHandler } from '../../src/assistant-process';
import { startWorker } from '../../src/main';

export type Fault = 'hold' | 'crash' | 'retry' | 'error';
export type FixtureDocument = { document: string; result: string; error: string };
export type ChildFixture = { source: FixtureDocument; attempt: number; fault?: Fault };
export type WorkerMessage =
  | { kind: 'started'; jobId: string; pid: number; cleanEnv: boolean; parentEnvironmentDenied: boolean }
  | { kind: 'held'; jobId: string; pid: number }
  | { kind: 'error-injected'; jobId: string }
  | { kind: 'result'; jobId: string; proposal: unknown };

const database = createDatabase(process.env.DATABASE_URL ?? '');
const objects = createPrivateObjects(process.env)!;
const faults = new Map<string, Fault>(JSON.parse(process.env.ISOLATION_FAULTS ?? '[]'));
const childEntry = pathToFileURL(process.env.ISOLATION_CHILD_ENTRY ?? '');
const { assistantJobs } = assistantSchema;

initializeObservability(createTelemetryOptions(process.env.ISOLATION_TELEMETRY_DIR ?? '', 'worker'));

function spawnIsolationChild() {
  const {
    executable,
    args: [shellOption, , scriptName, ...launcherArgs],
    options,
  } = assistantChildLaunch(childEntry);
  const capture = process.env.ISOLATION_CAPTURE_CHILD_OUTPUT === 'yes';
  // Keep the production setpriv and Node arguments. Only the fixture gets a second channel.
  const bootstrap = 'ulimit -c 0 && exec -c /usr/bin/env NODE_CHANNEL_FD=4 NODE_CHANNEL_SERIALIZATION_MODE=json "$@"';

  return spawn(executable, [shellOption, bootstrap, scriptName, ...launcherArgs], {
    ...options,
    stdio: ['ignore', capture ? 'pipe' : 'ignore', capture ? 'pipe' : 'ignore', 'pipe', 'ipc'],
  });
}

const isolationJob: JobHandler = async (job) => {
  const handles = [];

  for await (const handle of documentsForJob(database.db, objects, job.id)) {
    handles.push(handle);
  }

  if (handles.length !== 1) {
    throw new Error('isolation_fixture_document_count');
  }

  const bytes = await buffer(handles[0].open(job.signal));
  const [row] = await database.db
    .select({ attempt: assistantJobs.attempt })
    .from(assistantJobs)
    .where(eq(assistantJobs.id, job.id));

  job.signal.throwIfAborted();
  const child = spawnIsolationChild();

  child.stdout?.pipe(process.stdout, { end: false });
  child.stderr?.pipe(process.stderr, { end: false });
  child.on('message', (message: WorkerMessage) => process.send!(message));

  function release(message: unknown) {
    if (message === job.id && child.connected) {
      child.send('release', () => undefined);
    }
  }

  process.on('message', release);
  child.send(
    { source: JSON.parse(bytes.toString()) as FixtureDocument, attempt: row.attempt, fault: faults.get(job.id) },
    () => undefined,
  );

  try {
    const result = await runChildHandler(job, child);

    return result;
  } finally {
    process.off('message', release);
  }
};

void startWorker(isolationJob).catch(() => {
  process.exitCode = 1;
});
