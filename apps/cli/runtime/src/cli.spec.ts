import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from 'socket.io';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { VaultAgent } from './vault-agent';
import { readIpcIdentity } from './ipc-identity';
import { agentAvailable, startVaultSocket } from './vault-socket';

const cli = resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/cli.mjs');
const execute = promisify(execFile);
const email = 'member@example.test';
const accountId = '11111111-1111-4111-8111-111111111111';
const requestId = '22222222-2222-4222-8222-222222222222';
const userCode = '001234';
const anonymousCookie = 'visomi.sid=s%3Asynthetic-anonymous.signature';
const runtimeCookie = 'visomi.sid=s%3Asynthetic-runtime.signature';

let directory: string;
let path: string;
let origin: string;
let server: ReturnType<typeof createServer>;
let realtime: Server | undefined;
let approvalStatus: string;
let lifetime: number;
let active: boolean;
let returnUnauthorized: boolean;
let polls: number;
let cancelled: boolean;
let logoutStatus: number;
let redirectTo: string | undefined;

const run = (...args: string[]) =>
  execute(process.execPath, [cli, ...args], {
    timeout: 7500,
    env: { NIVE_WEB_ORIGIN: origin, NIVE_RUNTIME_DIR: directory, DEBUG: '*' },
  });
const login = () => run('login', '--email', email);

function session(authenticated: boolean) {
  return {
    authenticated,
    csrfToken: authenticated ? 'agent-csrf' : 'request-csrf',
    access: authenticated ? 'full' : 'anonymous',
    method: authenticated ? 'local-agent' : null,
    user: authenticated ? { id: accountId, email } : null,
  };
}

function json(response: ServerResponse, status: number, value: unknown, cookie?: string) {
  response.setHeader('Content-Type', 'application/json');

  if (cookie) {
    response.setHeader('Set-Cookie', `${cookie}; Path=/; HttpOnly`);
  }

  response.writeHead(status).end(JSON.stringify(value));
}

async function respond(request: IncomingMessage, response: ServerResponse) {
  const route = request.url?.replace(/^\/api\/(?:auth|vault\/agent)/, '');
  const cookie = request.headers.cookie;

  expect(request.headers.origin).toBe(origin);

  if (route === '/session') {
    expect(request.method).toBe('GET');

    if (redirectTo) {
      response.writeHead(302, { Location: redirectTo }).end();

      return;
    }

    const signedIn = active && cookie === runtimeCookie;
    const status = returnUnauthorized ? 401 : 200;

    json(response, status, session(signedIn), signedIn ? undefined : anonymousCookie);

    return;
  }

  expect(request.method).toBe('POST');
  expect(request.headers['x-csrf-token']).toBe(route === '/logout' ? 'agent-csrf' : 'request-csrf');
  expect(cookie).toBe(route === '/logout' ? runtimeCookie : anonymousCookie);
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(chunk);
  }

  const body: unknown = JSON.parse(Buffer.concat(chunks).toString());

  switch (route) {
    case '/device-approval/request':
      expect(body).toEqual({ email, kind: 'local-agent' });
      json(response, 201, { requestId, userCode, expiresAt: new Date(Date.now() + lifetime).toISOString() });
      break;
    case '/device-approval/status':
      expect(body).toEqual({ requestId });
      polls++;
      json(response, 200, { status: approvalStatus });
      break;
    case '/device-approval/consume':
      expect(body).toEqual({ requestId, userCode });
      expect(approvalStatus).toBe('approved');
      active = true;
      json(response, 200, session(true), runtimeCookie);
      break;
    case '/device-approval/cancel':
      expect(body).toEqual({ requestId });
      cancelled = true;
      response.writeHead(204).end();
      break;
    case '/logout':
      expect(body).toEqual({});
      active = logoutStatus !== 204;
      response.writeHead(logoutStatus).end();
      break;
    default:
      throw new Error('unexpected_route');
  }
}

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'nive-runtime-cli-'));

  directory = join(root, 'runtime');
  path = join(directory, 'account-session.json');
  approvalStatus = 'approved';
  lifetime = 5000;
  active = false;
  returnUnauthorized = false;
  polls = 0;
  cancelled = false;
  logoutStatus = 204;
  redirectTo = undefined;
  server = createServer((request, response) => {
    void respond(request, response).catch(() => response.destroy());
  });

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));

  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  if (realtime) {
    await realtime.close();

    realtime = undefined;
  } else {
    server.closeAllConnections();

    await new Promise<void>((done) => server.close(() => done()));
  }

  await rm(resolve(directory, '..'), { recursive: true, force: true });
});

it.each(['--help', '-h'])('prints the bare invocation usage to stdout and succeeds for %s', async (flag) => {
  const { stdout, stderr } = await run(flag);

  const lines = stdout.split('\n');

  expect(lines[0]).toMatch(/^Usage: nive /);
  expect(lines[0]).toContain('unlock [--for <duration>]');
  expect(lines.filter((line) => line.startsWith('nive household ') && line.includes('[--for'))).toEqual([
    'nive household unlock [--scope <id>] [--for <duration>]',
  ]);
  expect(lines).toContain('nive household status [--scope <id>] [--json] | nive household link|lock [--scope <id>]');
  expect(stdout).toContain('nive household to-pay [--date YYYY-MM-DD]');
  expect(lines).toContain('Unlock duration: whole minutes (1m–60m) or 1h.');
  expect(stderr).toBe('');

  await expect(run()).rejects.toMatchObject({ code: 1, stdout: '', stderr: stdout });

  await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rotates the IPC identity and retires the agent on logout', async () => {
  const stop = await startVaultSocket(directory, origin);

  try {
    const before = await readIpcIdentity(directory);

    await expect(run('logout')).resolves.toMatchObject({ stdout: 'Signed out.\n' });

    const after = await readIpcIdentity(directory);

    expect(before?.name).toMatch(/^[a-f0-9]{32}$/);
    expect(after?.name).toMatch(/^[a-f0-9]{32}$/);
    expect(after?.name).not.toBe(before?.name);
    expect(after?.secret.equals(before!.secret)).toBe(false);

    await expect.poll(() => agentAvailable(directory).catch(() => true)).toBe(false);
  } finally {
    stop();
  }
});

it('reports the sign-in requirement from the reminders command in JSON', async () => {
  const { stdout } = await run('reminders', 'list', '--json').catch((error: { stdout: string }) => error);

  expect(JSON.parse(stdout)).toEqual({
    status: 'error',
    error: 'login_required',
    message: 'Signed out. Run nive login.',
  });
});

it('logs in through the polling fallback, persists only private session data and revokes on logout', async () => {
  const result = await login();

  expect(result.stdout).toContain(`Pairing code: ${userCode}`);
  expect(result.stdout).toContain(`Approve at: ${origin}/en/security/devices/review?requestId=${requestId}`);
  expect(result.stdout).toContain('Signed in as m***@example.test.');
  expect(result.stdout).not.toContain(runtimeCookie);
  expect(result.stdout).not.toContain(email);
  expect(polls).toBe(1);
  const directoryInfo = await stat(directory);
  const fileInfo = await stat(path);
  const contents = await readFile(path, 'utf8');

  expect(directoryInfo.mode & 0o777).toBe(0o700);
  expect(fileInfo.mode & 0o777).toBe(0o600);
  expect(JSON.parse(contents)).toEqual({
    credential: runtimeCookie,
    accountId,
    origin,
    createdAt: expect.any(String),
  });

  await expect(run('status')).resolves.toMatchObject({ stdout: /^Signed in as m\*\*\*@example\.test since / });

  logoutStatus = 503;

  await expect(run('logout')).rejects.toMatchObject({ code: 1 });

  await expect(stat(path)).resolves.toBeDefined();

  logoutStatus = 204;

  await expect(run('logout')).resolves.toMatchObject({ stdout: 'Signed out.\n' });

  expect(active).toBe(false);

  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('routes the Today summary through the authenticated finance CLI', async () => {
  await expect(run('summary', '--today', '--json')).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining('"error":"login_required"'),
    stderr: '',
  });
});

it('routes shopping reads through the authenticated CLI', async () => {
  await expect(run('shopping', 'list', '--prefix', 'Note', '--json')).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining('"error":"login_required"'),
    stderr: '',
  });
});

it('uses the WebSocket notification to reconcile approval', async () => {
  approvalStatus = 'pending';
  realtime = new Server(server, { transports: ['websocket'] });
  const connected = once(realtime, 'connection');
  const result = login();
  const [socket] = await connected;

  expect(socket.handshake.auth).toEqual({ requestId });
  expect(socket.handshake.headers.origin).toBe(origin);
  expect(socket.handshake.headers.cookie).toBe(anonymousCookie);

  await vi.waitFor(() => expect(polls).toBe(1));

  approvalStatus = 'approved';
  socket.emit('device-approval:changed');

  await expect(result).resolves.toMatchObject({ stdout: /Signed in as m\*\*\*@example\.test/, stderr: '' });

  expect(polls).toBe(2);
});

it.each([
  ['denied', 'denied'],
  ['cancelled', 'cancelled'],
  ['pending', 'expired'],
])('exits without a credential when approval is %s', async (status, expected) => {
  approvalStatus = status;
  lifetime = status === 'pending' ? 250 : 5000;

  await expect(login()).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining(`Sign-in ${expected}.`) });

  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });

  expect(active).toBe(false);
});

it('cancels a pending approval when interrupted', async () => {
  approvalStatus = 'pending';
  const child = spawn(process.execPath, [cli, 'login', '--email', email], {
    env: { NIVE_WEB_ORIGIN: origin, NIVE_RUNTIME_DIR: directory },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = once(child, 'close');
  let stdout = '';

  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));

  try {
    await vi.waitFor(() => expect(stdout).toContain('Approve at: '));

    child.kill('SIGINT');

    await expect(done).resolves.toEqual([130, null]);

    expect(cancelled).toBe(true);
    expect(stdout).toContain('Sign-in cancelled.');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }

    await done;
  }
});

it.each([true, false])('removes stale credentials on signed-out session responses (401=%s)', async (unauthorized) => {
  await login();

  active = false;
  returnUnauthorized = unauthorized;

  await expect(run('status')).resolves.toMatchObject({ stdout: 'Signed out.\n' });

  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('refuses permissive directories, permissive files, symlinks and non-loopback HTTP', async () => {
  await mkdir(directory, { mode: 0o755 });

  await expect(run('status')).rejects.toMatchObject({ stderr: expect.stringContaining('permissions 0700') });

  await chmod(directory, 0o700);

  await login();

  await chmod(path, 0o644);

  await expect(run('status')).rejects.toMatchObject({ stderr: expect.stringContaining('permissions 0600') });

  const other = join(directory, 'other');

  await chmod(path, 0o600);

  await rm(path);

  await symlink(other, path);

  await expect(run('status')).rejects.toMatchObject({ stderr: expect.stringContaining('permissions 0600') });

  origin = 'http://example.test';

  await expect(run('status')).rejects.toMatchObject({ stderr: expect.stringContaining('HTTPS origin') });
});

it('refuses init with redirected output before creating any files', async () => {
  const recovery = resolve(directory, '..', 'recovery.txt');

  await expect(run('init')).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: expect.stringContaining('Run nive init with output going directly to an interactive terminal'),
  });

  await expect(run('init', '--recovery', recovery)).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: expect.stringContaining('Run nive init without --recovery.'),
  });

  await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });

  await expect(stat(recovery)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('requires an email option outside a terminal', async () => {
  await expect(run('login')).rejects.toMatchObject({ stderr: expect.stringContaining('pass --email') });
});

it('keeps the credential when the configured origin redirects to another host', async () => {
  await login();

  const redirected = vi.fn((_request: IncomingMessage, response: ServerResponse) => response.writeHead(204).end());
  const other = createServer(redirected);

  await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));

  redirectTo = `http://localhost:${(other.address() as AddressInfo).port}/session`;

  try {
    await expect(run('status')).rejects.toMatchObject({ code: 1 });

    expect(redirected).not.toHaveBeenCalled();

    await expect(stat(path)).resolves.toBeDefined();
  } finally {
    await new Promise<void>((done) => other.close(() => done()));
  }
});

it('returns usage in CLI status and Household MCP status', async () => {
  await login();

  const scopeId = crypto.randomUUID();
  const space = { usedBytes: 840, limitBytes: 1000 };
  const warning = 'Your vault is 84% full.';
  const invoke = vi.spyOn(VaultAgent.prototype, 'invoke').mockImplementation(async (command) => {
    expect(command).toMatchObject({ kind: 'vault-status' });

    return { status: 'unlocked', space, spaceWarning: warning };
  });
  const stop = await startVaultSocket(directory, origin);
  const client = new Client({ name: 'test', version: '1.0.0' });

  try {
    const personal = await run('status', '--json');
    const vault = await run('vault-status', '--json');
    const household = await run('household', 'status', '--scope', scopeId, '--json');

    expect(JSON.parse(personal.stdout)).toMatchObject({ status: 'signed_in', space });
    expect(JSON.parse(vault.stdout)).toMatchObject({ status: 'unlocked', space });
    expect(JSON.parse(household.stdout)).toMatchObject({ status: 'unlocked', space });
    const personalText = await run('status');
    const vaultText = await run('vault-status');
    const householdText = await run('household', 'status', '--scope', scopeId);

    expect(personalText.stdout).toContain(warning);
    expect(vaultText.stdout).toContain(warning);
    expect(householdText.stdout).toContain(warning);

    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
        env: { NIVE_RUNTIME_DIR: directory },
      }),
    );

    await expect(client.callTool({ name: 'nive_household_status', arguments: { scopeId } })).resolves.toMatchObject({
      structuredContent: { status: 'unlocked', space, spaceWarning: warning },
    });

    invoke.mockResolvedValue({ status: 'locked' });
    const locked = await run('status', '--json');

    expect(JSON.parse(locked.stdout)).not.toHaveProperty('space');
    expect(invoke.mock.calls.map(([command]) => command)).toContainEqual({ kind: 'vault-status', space: 'only' });
  } finally {
    await client.close();

    stop();

    invoke.mockRestore();
  }
}, 30_000);
