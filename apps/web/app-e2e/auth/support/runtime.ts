import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { workspaceRoot } from '@nx/devkit';

import { authClientHeaders, expect } from './fixtures';

const cli = join(workspaceRoot, 'dist/apps/personal-runtime/cli.mjs');
const agent = join(workspaceRoot, 'dist/apps/personal-runtime/agent.mjs');
const network = pathToFileURL(join(workspaceRoot, 'apps/web/app-e2e/auth/support/runtime-network.ts'));
const execute = promisify(execFile);
const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

export function runtimeProcess(env: NodeJS.ProcessEnv, args: string[], terminal = false) {
  const argv = [process.execPath, cli, ...args];
  const child = terminal
    ? spawn('script', ['-qefc', argv.map(quote).join(' '), '/dev/null'], { env: { ...env, SHELL: '/bin/sh' } })
    : spawn(process.execPath, [cli, ...args], { env });
  const finished = once(child, 'close');
  let stdout = '';
  let exited = false;

  void finished.then(() => {
    exited = true;
  });

  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));

  return {
    child,
    finished,
    output: () => stdout.replaceAll('\r', ''),
    respond: async (prompt: string, answer: string) => {
      await expect.poll(() => stdout).toContain(prompt);

      child.stdin.write(`${answer}\n`);
    },
    success: async () => {
      await expect.poll(() => exited, { timeout: 30_000 }).toBe(true);

      const [code] = await finished;

      expect(code, stdout).toBe(0);
    },
  };
}

export async function runtime(origin: string) {
  const directory = await mkdtemp(join(tmpdir(), 'nive-vault-auth-'));
  const env = {
    ...process.env,
    NIVE_RUNTIME_DIR: directory,
    NIVE_WEB_ORIGIN: origin,
    E2E_RUNTIME_ADDRESS: authClientHeaders()['x-forwarded-for'],
    NODE_OPTIONS: [process.env['NODE_OPTIONS'], `--import=${network.href}`].filter(Boolean).join(' '),
  };
  const child = spawn(process.execPath, [agent], { env, stdio: 'ignore' });
  const finished = once(child, 'close');

  return {
    directory,
    env,
    command: (args: string[]) => runtimeProcess(env, args, true),
    status: () => execute(process.execPath, [cli, 'vault-status'], { env, timeout: 15_000 }),
    stop: async () => {
      child.kill('SIGTERM');

      await finished;

      await rm(directory, { recursive: true, force: true });
    },
  };
}
