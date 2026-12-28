import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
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
import type { Page, TestInfo } from '@playwright/test';
import { createDatabase, vaultSchema } from '@visomi-stack/backend-db';
import { and, eq } from 'drizzle-orm';
import { wrappingContextSchema } from '@visomi-stack/shared-db';
import {
  effLargeWordlist,
  readRecoveryCopy,
  restoreDeviceIdentity,
  WebCryptoDevices,
} from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

import { formerVaultOrigin } from './auth-fixture-config';
import { beginApproval } from './change-confirmation';
import { authClientHeaders, expect, surfacePath, waitForRequestWindow } from './fixtures';
import { fixtureMcpTransport } from './mcp-stdio';

const workspaceBundle = join(workspaceRoot, 'dist/apps/cli/runtime');
const network = pathToFileURL(join(workspaceRoot, 'apps/web/app-e2e/auth/support/runtime-network.ts'));
const execute = promisify(execFile);
const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

function runtimeEntrypoint(env: NodeJS.ProcessEnv, entrypoint: 'cli.mjs' | 'main.mjs'): string {
  const published = env['E2E_PUBLISHED_MCP_BUNDLE'];

  return published ? join(published, 'gonive-mcp.mjs') : join(workspaceBundle, entrypoint);
}

export function runtimeProcess(env: NodeJS.ProcessEnv, args: string[], terminal = false) {
  const cli = runtimeEntrypoint(env, 'cli.mjs');
  const argv = [process.execPath, cli, ...args];
  const directory = env['NIVE_RUNTIME_DIR'];
  const limitCount = () =>
    directory ? (statSync(join(directory, 'vault-429-count'), { throwIfNoEntry: false })?.size ?? 0) : 0;
  const initialLimitCount = limitCount();
  const child = terminal
    ? spawn('script', ['-qefc', argv.map(quote).join(' '), '/dev/null'], { env: { ...env, SHELL: '/bin/sh' } })
    : spawn(process.execPath, [cli, ...args], { env });
  const finished = once(child, 'close');
  let stdout = '';
  let exited = false;
  const exitReason = () => {
    if (!directory) {
      return 'output redacted';
    }

    const output = stdout.replaceAll('\r', '');

    if (
      /^The server request limit was reached\. Retry in a minute\.(?: \(rate_limited\))?$/m.test(output) ||
      /^\{(?:"status":"error",)?"error":"rate_limited"[,}]/m.test(output)
    ) {
      return 'rate_limited';
    }

    return limitCount() > initialLimitCount ? 'vault_429_observed' : 'unclassified';
  };

  void finished
    .finally(() => {
      exited = true;
    })
    .catch(() => undefined);

  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));

  return {
    child,
    finished,
    output: () => stdout.replaceAll('\r', ''),
    respond: async (prompt: string, answer: string) => {
      const label = prompt.trim();

      await expect
        .poll(() => stdout.includes(prompt) || exited, { timeout: 30_000, message: `Expected runtime prompt ${label}` })
        .toBe(true);

      expect(stdout.includes(prompt), `Runtime exited before ${label} (${exitReason()})`).toBe(true);

      child.stdin.write(`${answer}\n`);
    },
    // Joining a vault derives the PIN key before it prints this link, so a busy machine needs more than 5 seconds.
    approvalUrl: async () => {
      const link = /^Approve at: (.+)$/m;

      await expect
        .poll(() => link.test(stdout.replaceAll('\r', '')) || exited, {
          message: 'Expected runtime approval URL',
          timeout: 20_000,
        })
        .toBe(true);

      const url = link.exec(stdout.replaceAll('\r', ''))?.[1];

      expect(url, `Runtime exited before its approval URL (${exitReason()})`).toBeDefined();

      return url!;
    },
    success: async () => {
      await expect.poll(() => exited, { timeout: 30_000 }).toBe(true);

      const [code] = await finished;

      expect(code, `Runtime CLI exited with code ${code} (${exitReason()})`).toBe(0);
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

async function attachRuntimeRecord(info: TestInfo, role: string, record: string) {
  // Playwright truncates inline text attachments to 300 characters in the terminal.
  const parts = record.match(/[\s\S]{1,299}(?:\n|$)/g) ?? [];

  for (const [index, body] of parts.entries()) {
    await info.attach(`runtime-revoke-${role}-${index + 1}`, { body: body.trimEnd(), contentType: 'text/plain' });
  }
}

async function stopChild(child: ChildProcess, finished: Promise<unknown>) {
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 3000);

  try {
    await finished;
  } finally {
    clearTimeout(force);
  }
}

async function runCleanups(cleanups: Iterable<() => Promise<void>>) {
  const results = await Promise.allSettled(Array.from(cleanups, async (cleanup) => cleanup()));
  const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));

  if (errors.length) {
    throw new AggregateError(errors, 'Fixture runtime cleanup failed');
  }
}

async function startRuntime(
  lifetime: AbortSignal,
  origin: string,
  {
    captureTelemetry = false,
    captureRevokeDiagnostics = false,
    publishedBundle,
  }: { captureTelemetry?: boolean; captureRevokeDiagnostics?: boolean; publishedBundle?: string } = {},
) {
  const directory = await mkdtemp(join(process.platform === 'linux' ? '/tmp' : tmpdir(), 'nive-e2e-'));
  const diagnosticsMarker = captureTelemetry ? `nive-fixture-diagnostics-${randomUUID()}` : '';
  const env = {
    ...process.env,
    ...(process.platform === 'linux' && {
      // Match headless CI even on a developer desktop. The daemon exercises its real PIN-only fallback.
      DBUS_SESSION_BUS_ADDRESS: undefined,
      XDG_RUNTIME_DIR: undefined,
      DISPLAY: undefined,
    }),
    NIVE_RUNTIME_DIR: directory,
    NIVE_WEB_ORIGIN: formerVaultOrigin(origin),
    E2E_RUNTIME_ADDRESS: authClientHeaders()['x-forwarded-for'],
    E2E_RUNTIME_DIAGNOSTICS_MARKER: diagnosticsMarker,
    E2E_RUNTIME_REVOKE_DIAGNOSTICS: String(captureRevokeDiagnostics),
    E2E_RUNTIME_OWNED_AGENT: '',
    E2E_PUBLISHED_MCP_BUNDLE: publishedBundle,
    NODE_OPTIONS: [process.env['NODE_OPTIONS'], `--import=${network.href}`].filter(Boolean).join(' '),
  };
  const childCleanups = new Set<() => Promise<void>>();
  const ownChild = (child: ChildProcess, cleanup: () => Promise<void>) => {
    childCleanups.add(cleanup);
    child.once('close', () => childCleanups.delete(cleanup));
  };
  const spawnCommand = (args: string[], terminal = false) => {
    lifetime.throwIfAborted();
    const command = runtimeProcess(env, args, terminal);

    ownChild(command.child, () => stopChild(command.child, command.finished));

    return command;
  };
  const executeCommand = async (args: string[], { timeout }: { timeout?: number } = {}) => {
    lifetime.throwIfAborted();
    const result = execute(process.execPath, [runtimeEntrypoint(env, 'cli.mjs'), ...args], { env, timeout });
    const finished = once(result.child, 'close');

    void finished.catch(() => undefined);
    ownChild(result.child, () => stopChild(result.child, finished));

    return result;
  };
  let diagnostics = '';
  const start = () => {
    lifetime.throwIfAborted();
    const child = spawn(process.execPath, [join(publishedBundle ?? workspaceBundle, 'agent.mjs')], {
      env: { ...env, E2E_RUNTIME_OWNED_AGENT: 'true' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    for (const output of [child.stdout, child.stderr]) {
      output?.setEncoding('utf8').on('data', (chunk: string) => (diagnostics += chunk));
    }

    return { child, finished: once(child, 'close') };
  };
  let running: ReturnType<typeof start> | undefined;
  let socketPath: string;
  const waitUntilReady = async () => {
    const { child, finished } = running!;
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime, controller.signal, AbortSignal.timeout(10_000)]);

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

    await stopChild(child, finished);

    running = undefined;

    const stillListening = await acceptsConnections(socketPath, AbortSignal.timeout(1000));

    if (stillListening) {
      throw new Error('Runtime socket still accepts connections after fixture agent teardown');
    }
  };
  const stop = async () => {
    try {
      await runCleanups([...childCleanups, stopAgent]);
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
    process: (args: string[]) => spawnCommand(args),
    command: (args: string[]) => spawnCommand(args, true),
    execute: executeCommand,
    connectMcp: (review?: RuntimeMcpReview) => {
      lifetime.throwIfAborted();

      return connectRuntimeMcp(env, review, (transport) => ownChild(transport.child, transport.stop));
    },
    status: async () => {
      await waitForRequestWindow(6);

      return executeCommand(['vault-status'], { timeout: 15_000 });
    },
    diagnostics: () => diagnostics,
    diagnosticsMarker,
    attachRevokeDiagnostics: async (mcpPid: number | null, info: TestInfo) => {
      try {
        const child = running?.child;
        const agentRunning = child?.exitCode === null && child.signalCode === null;
        const readRecord = (pid: number | null | undefined) =>
          readFile(join(directory, `revoke-diagnostics-${pid}`), 'utf8').catch(() => 'missing');
        const [agent, mcp, storedRevoked] = await Promise.all([
          readRecord(child?.pid),
          readRecord(mcpPid),
          readFile(join(directory, 'vault.json'), 'utf8')
            .then((state) => (JSON.parse(state) as { revoked?: unknown } | null)?.revoked === true)
            .catch(() => 'unreadable'),
        ]);

        await info.attach('runtime-revoke-state', {
          body: `agent-running=${agentRunning}\nstored-revoked=${storedRevoked}`,
          contentType: 'text/plain',
        });

        await attachRuntimeRecord(info, 'agent', agent);

        await attachRuntimeRecord(info, 'mcp', mcp);
      } catch {
        // Keep the original poll failure even when diagnostics cannot be attached.
      }
    },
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

export type RuntimeFixture = Omit<Awaited<ReturnType<typeof startRuntime>>, 'stop'>;
export type RuntimeFactory = (origin: string, options?: Parameters<typeof startRuntime>[2]) => Promise<RuntimeFixture>;

export async function useRuntimes(use: (runtime: RuntimeFactory) => Promise<void>) {
  const lifetime = new AbortController();
  const runtimes: ReturnType<typeof startRuntime>[] = [];

  try {
    await use(async (origin, options) => {
      lifetime.signal.throwIfAborted();
      const starting = startRuntime(lifetime.signal, origin, options);

      runtimes.push(starting);
      const { stop: _stop, ...runtime } = await starting;

      return runtime;
    });
  } finally {
    lifetime.abort();

    await runCleanups(
      runtimes.map((starting) => async () => {
        // Failed startups clean themselves up before rejecting.
        const runtime = await starting.catch(() => undefined);

        await runtime?.stop();
      }),
    );
  }
}

export async function expectEncryptedRuntimeRecovery(local: RuntimeFixture, output: string) {
  const headingCount = output.match(/^Recovery words: /gm)?.length ?? 0;

  expect(headingCount).toBe(1);
  const phrase = /^Recovery words: (.+)$/m.exec(output)?.[1] ?? '';
  const words = phrase.split(' ');

  expect(words.length === 12 && words.every((word) => effLargeWordlist.includes(word))).toBe(true);
  expect(output.includes('Your backup is pending')).toBe(true);

  const snapshot = await readFile(join(local.directory, 'vault.json'), 'utf8');
  const { enrollment } = z
    .object({ enrollment: z.object({ binding: wrappingContextSchema }) })
    .parse(JSON.parse(snapshot));
  const { key, ownerId } = enrollment.binding;
  const fixture = await readFile(join(process.env['E2E_TELEMETRY_DIR']!, 'database.json'), 'utf8');
  const connection = createDatabase(z.object({ url: z.url() }).parse(JSON.parse(fixture)).url);

  try {
    const { recoveryCopies } = vaultSchema;
    const [row] = await connection.db
      .select()
      .from(recoveryCopies)
      .where(and(eq(recoveryCopies.tenantId, key.scope.tenantId), eq(recoveryCopies.domain, key.domain)));

    expect(Boolean(row)).toBe(true);
    expect(snapshot.includes(phrase)).toBe(false);
    expect(JSON.stringify(row.copy).includes(phrase)).toBe(false);

    const recovered = await readRecoveryCopy(row.copy, { key, ownerId, origin: row.copy.origin }, phrase);

    try {
      const identity = await restoreDeviceIdentity(crypto, recovered.bytes);
      const { encryption } = await new WebCryptoDevices(crypto).publicKeys(identity);

      expect(encryption).toBe(recovered.recipient.encryption);
    } finally {
      recovered.bytes.fill(0);
    }
  } finally {
    await connection.pool.end();
  }
}

export async function reviewRuntimeTransactionPlan(local: RuntimeFixture, path: string, answer: 'y' | 'n') {
  const apply = local.command(['apply', '--plan', path, '--json']);

  try {
    await apply.respond('Apply this plan? [y/N] ', answer);

    await apply.success();

    const receipt = apply.output().trimEnd().split('\n').at(-1) ?? '';

    return z
      .discriminatedUnion('status', [
        z.object({ status: z.literal('declined') }),
        z.object({
          status: z.literal('applied'),
          data: z.object({ results: z.array(z.object({ movementId: z.uuid() })) }),
        }),
      ])
      .parse(JSON.parse(receipt));
  } finally {
    apply.child.kill();
  }
}

export async function approveRuntimeAccount(page: Page, local: RuntimeFixture, email: string) {
  const command = local.process(['login', '--email', email]);

  try {
    await expect
      .poll(() => /^Approve at: .+$/m.test(command.output()), { message: 'Expected runtime approval URL' })
      .toBe(true);

    const code = /^Pairing code: (\d{6})$/m.exec(command.output())![1];
    const url = /^Approve at: (.+)$/m.exec(command.output())![1];

    const approval = new URL(url);

    await page.goto(approval.href, { waitUntil: 'commit' });

    await expect(page).toHaveURL(surfacePath('app', approval.pathname + approval.search), { timeout: 30_000 });

    await beginApproval(page, { email });

    await page.getByLabel('Pairing code', { exact: true }).fill(code);

    await page.getByRole('button', { name: 'Approve request', exact: true }).click();

    await command.success();
  } finally {
    command.child.kill();
  }
}

export async function joinRuntimeVault(
  page: Page,
  local: RuntimeFixture,
  runtimePin: string,
  browserPin: string,
  { fromOpenVault = false } = {},
) {
  await waitForRequestWindow(34);

  const command = local.command(['join']);

  try {
    await command.respond('New vault PIN: ', runtimePin);

    await command.respond('Confirm new vault PIN: ', runtimePin);

    const approvalUrl = await command.approvalUrl();
    const code = /^Vault pairing code: (\d{8})$/m.exec(command.output())![1];

    if (!fromOpenVault) {
      await page.goto(approvalUrl);

      await page.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

      await page.getByLabel('Your PIN', { exact: true }).fill(browserPin);

      await page.getByRole('link', { name: 'Link a device', exact: true }).click();
    }

    await page.getByRole('link', { name: 'Review request', exact: true }).click();

    await page.getByLabel('Pairing code', { exact: true }).fill(code);

    await page.getByLabel('Your PIN', { exact: true }).fill(browserPin);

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

export async function connectRuntimeMcp(
  env: NodeJS.ProcessEnv,
  review?: RuntimeMcpReview,
  ownTransport?: (transport: ReturnType<typeof fixtureMcpTransport>) => void,
) {
  const client = new Client(
    { name: 'nive-runtime-e2e', version: '1.0.0' },
    review ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  const transport = fixtureMcpTransport(process.execPath, [runtimeEntrypoint(env, 'main.mjs')], env);

  ownTransport?.(transport);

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

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    await waitForRequestWindow(10);

    return client.callTool({ name, arguments: args }, undefined, { timeout: 20_000, signal: transport.invalidOutput });
  };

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
