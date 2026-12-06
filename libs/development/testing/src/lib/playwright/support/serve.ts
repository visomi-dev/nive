import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { pruneTestBuildImages } from '../../cleanup';
import { prepareTestAppBuild, prepareTestImages, runTestCompose } from '../../compose';
import type { TestCompose } from '../../compose';
import { testPostgres } from '../../postgres';

export async function serveTestApplication(app: TestCompose['app']) {
  const directory = process.env.E2E_TELEMETRY_DIR;

  if (!directory) {
    throw new Error('isolated_telemetry_directory_required');
  }

  const controller = new AbortController();
  let postgres: Awaited<ReturnType<typeof testPostgres>> | undefined;
  let buildOwner: TestCompose | undefined;
  let resolveStopped: () => void;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  const stop = () => {
    controller.abort();
    resolveStopped();
  };
  // Detached containers do not keep Node's event loop alive while Playwright owns this wrapper.
  const keepAlive = setInterval(() => undefined, 1000);

  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  try {
    const resource = await testPostgres(join(directory, 'postgres.json'), app, controller.signal);

    postgres = resource;
    controller.signal.throwIfAborted();

    await writeFile(join(directory, 'database.json'), JSON.stringify({ url: postgres.url }));

    const context = await prepareTestAppBuild(postgres.compose);

    controller.signal.throwIfAborted();

    buildOwner = postgres.compose;

    const rebuilt = await prepareTestImages(buildOwner, controller.signal);

    if (!rebuilt) {
      buildOwner = undefined;
    }

    // Remove staged inputs before mounting the telemetry directory into the app.
    await rm(context, { recursive: true, force: true });

    controller.signal.throwIfAborted();

    // Await successful initialization explicitly; some Compose providers mishandle one-shot dependencies.
    await runTestCompose(postgres.compose, ['run', '--rm', '--no-deps', 'database-init']);

    controller.signal.throwIfAborted();

    // Wait for container creation to settle before running down, even if shutdown arrives during up.
    await runTestCompose(postgres.compose, ['up', '-d', '--no-deps', '--no-build', 'app']);

    await stopped;
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    clearInterval(keepAlive);

    try {
      await postgres?.stop();
    } finally {
      if (buildOwner) {
        await pruneTestBuildImages(buildOwner);
      }
    }
  }
}
