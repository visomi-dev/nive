import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { workspaceRoot } from '@nx/devkit';
import type { Page } from '@playwright/test';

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
  const temporaryRoot = join(workspaceRoot, 'tmp');

  await mkdir(temporaryRoot, { recursive: true });

  // Keep the private Unix socket path inside the checkout and short enough for bind().
  const directory = await mkdtemp(join(temporaryRoot, 'nv-'));
  const env = {
    ...process.env,
    NIVE_RUNTIME_DIR: directory,
    NIVE_WEB_ORIGIN: origin,
    E2E_RUNTIME_ADDRESS: authClientHeaders()['x-forwarded-for'],
    NODE_OPTIONS: [process.env['NODE_OPTIONS'], `--import=${network.href}`].filter(Boolean).join(' '),
  };
  let diagnostics = '';
  const start = () => {
    const child = spawn(process.execPath, [agent], { env, stdio: ['ignore', 'pipe', 'pipe'] });

    for (const output of [child.stdout, child.stderr]) {
      output.setEncoding('utf8').on('data', (chunk: string) => (diagnostics += chunk));
    }

    return { child, finished: once(child, 'close') };
  };
  let running = start();

  return {
    directory,
    env,
    command: (args: string[]) => runtimeProcess(env, args, true),
    status: () => execute(process.execPath, [cli, 'vault-status'], { env, timeout: 15_000 }),
    diagnostics: () => diagnostics,
    restart: async () => {
      running.child.kill('SIGKILL');

      const result = await running.finished;

      expect(result).toEqual([null, 'SIGKILL']);

      running = start();
    },
    stop: async () => {
      running.child.kill('SIGTERM');

      await running.finished;

      await rm(directory, { recursive: true, force: true });
    },
  };
}

export async function approveRuntimeAccount(page: Page, env: NodeJS.ProcessEnv, email: string) {
  const command = runtimeProcess(env, ['login', '--email', email]);

  try {
    await expect.poll(command.output).toMatch(/^Approve at: .+$/m);

    const code = /^Pairing code: (\d{6})$/m.exec(command.output())![1];
    const url = /^Approve at: (.+)$/m.exec(command.output())![1];

    await page.goto(url);

    await page.getByLabel('Pairing code', { exact: true }).fill(code);

    await page.getByRole('button', { name: 'Approve request', exact: true }).click();

    await command.success();
  } finally {
    command.child.kill();
  }
}

export async function joinRuntimeVault(
  page: Page,
  local: Awaited<ReturnType<typeof runtime>>,
  runtimePin: string,
  browserPin: string,
) {
  const command = local.command(['join']);

  try {
    await command.respond('New vault PIN: ', runtimePin);

    await command.respond('Confirm new vault PIN: ', runtimePin);

    await expect.poll(command.output).toMatch(/^Approve at: .+$/m);

    const code = /^Vault pairing code: (\d{8})$/m.exec(command.output())![1];

    await page.goBack();

    await page.getByRole('link', { name: 'Link a device', exact: true }).click();

    await page.getByRole('link', { name: 'Review request', exact: true }).click();

    await page.getByLabel('Pairing code', { exact: true }).fill(code);

    await page.getByLabel('Confirm local PIN', { exact: true }).fill(browserPin);

    await page.getByRole('button', { name: 'Approve this device', exact: true }).click();

    await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible({ timeout: 45_000 });

    await command.success();
  } finally {
    command.child.kill();
  }
}
