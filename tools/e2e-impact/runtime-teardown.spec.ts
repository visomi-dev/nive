import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { expect, test } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const playground = join(root, 'tmp');
const playwright = createRequire(import.meta.url).resolve('@playwright/test/cli');
const tsconfig = join(root, 'apps/web/app-e2e/tsconfig.json');
const fixtures = join(root, 'apps/web/app-e2e/auth/support/fixtures');
const startupTimeout = 45_000;
const runnerTimeout = 45_000;
const probeTimeout = startupTimeout + runnerTimeout + 10_000;

// Stand in for the published entrypoint. The fixture still starts, monitors and stops the process itself.
const agent = `
  import { writeFileSync } from 'node:fs';
  import { createServer } from 'node:net';
  import { join } from 'node:path';

  const directory = process.env.NIVE_RUNTIME_DIR;
  if (process.env.NODE_CHANNEL_FD !== undefined) throw new Error('Inherited IPC descriptor');
  writeFileSync(join(import.meta.dirname, 'agent-' + process.pid + '.json'), JSON.stringify({ pid: process.pid, directory }));
  createServer((socket) => socket.end()).listen(join(directory, 'agent.sock'));
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }

    throw error;
  }
}

test.each([
  { mode: 'timeout', exitCode: 1, outcome: /Test timeout of 1000ms exceeded/ },
  { mode: 'SIGINT', exitCode: 130, outcome: /1 interrupted/ },
  { mode: 'killed worker', exitCode: 1, outcome: /worker process exited unexpectedly.*SIGKILL/i },
])(
  'stops every fixture runtime agent after $mode',
  async ({ mode, exitCode, outcome }) => {
    mkdirSync(playground, { recursive: true });
    const bundle = mkdtempSync(join(playground, 'runtime-teardown-'));
    const worker = join(bundle, 'worker.pid');
    const agents = () =>
      readdirSync(bundle)
        .filter((file) => /^agent-\d+\.json$/.test(file))
        .map((file) => JSON.parse(readFileSync(join(bundle, file), 'utf8')) as { pid: number; directory: string });

    writeFileSync(join(bundle, 'agent.mjs'), agent);
    writeFileSync(
      join(bundle, 'playwright.config.mjs'),
      `export default { testDir: '.', outputDir: './test-results', timeout: ${probeTimeout} };`,
    );
    writeFileSync(
      join(bundle, 'runtime.spec.ts'),
      `
      import { renameSync, writeFileSync } from 'node:fs';
      import { runtimeTest as test } from ${JSON.stringify(fixtures)};

      test('waits indefinitely with two live agents', async ({ runtime }) => {
        const start = () => runtime('http://vault.nive.localhost', { publishedBundle: ${JSON.stringify(bundle)} });
        await Promise.all([start(), start()]);
        const marker = ${JSON.stringify(worker)};
        writeFileSync(marker + '.tmp', String(process.pid));
        renameSync(marker + '.tmp', marker);
        if (${mode === 'timeout'}) test.setTimeout(1000);
        await new Promise(() => {});
      });
    `,
    );

    const runner = spawn(
      process.execPath,
      [playwright, 'test', '--tsconfig', tsconfig, '--workers=1', '--retries=0', '--trace=off', '--reporter=line'],
      { cwd: bundle, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const finished = once(runner, 'close');
    let closed = false;
    let output = '';

    runner.once('close', () => (closed = true));

    for (const stream of [runner.stdout, runner.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
    }

    try {
      await expect.poll(() => existsSync(worker) || closed, { timeout: startupTimeout }).toBe(true);

      expect(existsSync(worker), output).toBe(true);
      const started = agents();

      expect(started).toHaveLength(2);

      if (mode === 'SIGINT') {
        expect(runner.kill('SIGINT')).toBe(true);
      } else if (mode === 'killed worker') {
        expect(process.kill(Number(readFileSync(worker, 'utf8')), 'SIGKILL')).toBe(true);
      }

      await expect.poll(() => closed, { timeout: runnerTimeout }).toBe(true);

      const result = await finished;

      expect(result, output).toEqual([exitCode, null]);
      expect(output).toMatch(outcome);

      await expect.poll(() => started.filter(({ pid }) => alive(pid)), { timeout: 2000 }).toEqual([]);

      if (mode !== 'killed worker') {
        for (const { directory } of started) {
          expect(existsSync(directory)).toBe(false);
        }
      }
    } finally {
      // Let fixture teardown clean up startups that have yet to record an agent PID.
      if (runner.pid && runner.exitCode === null && runner.signalCode === null) {
        runner.kill('SIGINT');
        const stopped = await Promise.race([finished.then(() => true), delay(2000, false, { ref: false })]);

        if (!stopped) {
          process.kill(-runner.pid, 'SIGKILL');
        }
      }

      await finished;

      for (const { pid, directory } of agents()) {
        if (alive(pid)) {
          process.kill(pid, 'SIGKILL');
        }

        rmSync(directory, { force: true, recursive: true });
      }

      rmSync(bundle, { force: true, recursive: true });
    }
  },
  probeTimeout + 10_000,
);
