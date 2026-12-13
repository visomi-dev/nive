import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  ElicitRequestSchema,
  LoggingMessageNotificationSchema,
  type ElicitRequestFormParams,
} from '@modelcontextprotocol/sdk/types.js';
import type { ImportBatch } from '@nive/finance';
import { workspaceRoot } from '@nx/devkit';
import type { Page } from '@playwright/test';

import { authClientHeaders, expect } from './fixtures';
import { fixtureMcpTransport } from './mcp-stdio';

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
      await expect.poll(() => stdout.includes(prompt), { message: 'Expected runtime CLI prompt' }).toBe(true);

      child.stdin.write(`${answer}\n`);
    },
    success: async () => {
      await expect.poll(() => exited, { timeout: 30_000 }).toBe(true);

      const [code] = await finished;

      expect(code, `Runtime CLI exited with code ${code} (output redacted)`).toBe(0);
    },
  };
}

async function acceptsConnections(path: string, signal: AbortSignal): Promise<boolean> {
  const socket = createConnection({ path, signal });

  try {
    await once(socket, 'connect');

    return true;
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return false;
    }

    throw error;
  } finally {
    socket.destroy();
  }
}

export async function runtime(origin: string, { captureTelemetry = false } = {}) {
  const directory = await mkdtemp(join(process.platform === 'linux' ? '/tmp' : tmpdir(), 'nive-e2e-'));
  const diagnosticsMarker = captureTelemetry ? `nive-fixture-diagnostics-${randomUUID()}` : '';
  const env = {
    ...process.env,
    NIVE_RUNTIME_DIR: directory,
    NIVE_WEB_ORIGIN: origin,
    E2E_RUNTIME_ADDRESS: authClientHeaders()['x-forwarded-for'],
    E2E_RUNTIME_DIAGNOSTICS_MARKER: diagnosticsMarker,
    E2E_RUNTIME_OWNED_AGENT: '',
    NODE_OPTIONS: [process.env['NODE_OPTIONS'], `--import=${network.href}`].filter(Boolean).join(' '),
  };
  let diagnostics = '';
  const start = () => {
    const child = spawn(process.execPath, [agent], {
      env: { ...env, E2E_RUNTIME_OWNED_AGENT: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    for (const output of [child.stdout, child.stderr]) {
      output.setEncoding('utf8').on('data', (chunk: string) => (diagnostics += chunk));
    }

    return { child, finished: once(child, 'close') };
  };
  let running: ReturnType<typeof start> | undefined;
  let socketPath: string;
  const waitUntilReady = async () => {
    const { child, finished } = running!;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);

    try {
      await Promise.race([
        finished.then(([code, reason]) => {
          throw new Error(`Fixture runtime agent exited before readiness (${reason ?? code})`);
        }),
        (async () => {
          for (;;) {
            const connected = await acceptsConnections(socketPath, signal);

            if (connected) {
              break;
            }

            await delay(25, undefined, { signal });
          }

          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error('Fixture runtime agent exited before readiness');
          }
        })(),
      ]);
    } finally {
      controller.abort();
    }
  };
  const stopAgent = async () => {
    if (!running) {
      return;
    }

    const { child, finished } = running;

    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 3000);

    try {
      await finished;

      running = undefined;
    } finally {
      clearTimeout(force);
    }

    const stillListening = await acceptsConnections(socketPath, AbortSignal.timeout(1000));

    if (stillListening) {
      throw new Error('Runtime socket still accepts connections after fixture agent teardown');
    }
  };
  const stop = async () => {
    try {
      await stopAgent();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };

  try {
    // The agent binds the canonical path. Reserve a byte for the terminator in macOS's 104-byte socket path.
    const canonicalDirectory = await realpath(directory);

    socketPath = join(canonicalDirectory, 'agent.sock');

    if (Buffer.byteLength(socketPath) >= 104) {
      throw new Error('Fixture runtime socket path exceeds 103 bytes');
    }

    running = start();

    await waitUntilReady();
  } catch (error) {
    await stop();

    throw error;
  }

  return {
    directory,
    env,
    command: (args: string[]) => runtimeProcess(env, args, true),
    status: () => execute(process.execPath, [cli, 'vault-status'], { env, timeout: 15_000 }),
    diagnostics: () => diagnostics,
    diagnosticsMarker,
    waitUntilReady,
    restart: async () => {
      running!.child.kill('SIGKILL');

      const result = await running!.finished;

      expect(result).toEqual([null, 'SIGKILL']);

      // Other platforms lack the Linux startup guard that lets the runtime reclaim a stale socket.
      if (process.platform !== 'linux') {
        await rm(socketPath, { force: true });
      }

      running = start();

      await waitUntilReady();
    },
    stopAgent,
    stop,
  };
}

export async function approveRuntimeAccount(page: Page, env: NodeJS.ProcessEnv, email: string) {
  const command = runtimeProcess(env, ['login', '--email', email]);

  try {
    await expect
      .poll(() => /^Approve at: .+$/m.test(command.output()), { message: 'Expected runtime approval URL' })
      .toBe(true);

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

    await expect
      .poll(() => /^Approve at: .+$/m.test(command.output()), { message: 'Expected runtime approval URL' })
      .toBe(true);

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

export type RuntimeMcpReview = (
  message: string,
  schema: ElicitRequestFormParams['requestedSchema'],
) =>
  | { action: 'accept' | 'decline'; content?: Record<string, string> }
  | Promise<{
      action: 'cancel';
    }>;

export async function connectRuntimeMcp(env: NodeJS.ProcessEnv, review?: RuntimeMcpReview) {
  const client = new Client(
    { name: 'nive-runtime-e2e', version: '1.0.0' },
    review ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  const transport = fixtureMcpTransport(
    process.execPath,
    [join(workspaceRoot, 'dist/apps/personal-runtime/main.mjs')],
    env,
  );

  const stderr: Buffer[] = [];
  const notifications: string[] = [];

  transport.child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  client.setNotificationHandler(LoggingMessageNotificationSchema, ({ params }) => {
    notifications.push(JSON.stringify(params));
  });

  if (review) {
    client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
      if (params.mode === 'url') {
        throw new Error('Expected form elicitation');
      }

      return review(params.message, params.requestedSchema);
    });
  }

  try {
    await client.connect(transport, { signal: transport.invalidOutput });

    transport.invalidOutput.throwIfAborted();
  } catch (error) {
    const connectionError = transport.invalidOutput.reason ?? error;

    await transport.stop().catch(() => undefined);

    throw connectionError;
  }

  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }, undefined, { timeout: 20_000, signal: transport.invalidOutput });

  return {
    client,
    transport: {
      get pid() {
        return transport.child.pid ?? null;
      },
    },
    close: async () => {
      await client.close();

      await transport.stop();

      transport.invalidOutput.throwIfAborted();
    },
    diagnostics: () => [Buffer.concat(stderr).toString('utf8'), ...notifications].join('\n'),
    call,
    apply: (batch: ImportBatch) => call('nive_prepare_import', batch),
  };
}
