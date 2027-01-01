import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { ipcIdentityFile } from './src/ipc-identity';
import { windowsPrivatePathTimeoutMs } from './src/private-path';
import { systemKeychain } from './src/vault-keychain';

const archive = resolve(process.argv[2]);
const unpacked = await mkdtemp(join(tmpdir(), 'nive-'));
const windows = process.platform === 'win32';
const directory = windows ? join(process.env['LOCALAPPDATA']!, `Nive smoke ${randomUUID()}`) : join(unpacked, 'rt');
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  ),
  DO_NOT_TRACK: '1',
  NIVE_RUNTIME_DIR: directory,
  NIVE_WEB_ORIGIN: 'http://127.0.0.1:9',
};
// Leave room for sequential ACL checks, a directory retry and the IPC handshake.
const options = { env, windowsHide: true, timeout: windows ? 120_000 : 30_000, encoding: 'utf8' } as const;

function enableTelemetry(cli: string) {
  if (!windows) {
    assert.match(execFileSync(process.execPath, [cli, 'telemetry', 'enable'], options), /saved preference is enabled/);

    return;
  }

  // Capture the packed CLI's first check without warming up PowerShell beforehand.
  const started = performance.now();
  const result = spawnSync(process.execPath, [cli, 'telemetry', 'enable'], {
    ...options,
    env: { ...env, WINDOWS_PATH_DIAGNOSTICS: '1' },
  });

  for (const line of (result.stderr ?? '').split(/\r?\n/)) {
    if (
      /^Windows private path (?:directory|create|read) (?:private|exists|unexpected_output|denied|outside_local_app_data|failed|timed_out|start_failed|aborted|output_limit|input_failed) \d+ms$/.test(
        line,
      )
    ) {
      console.log(line);
    }
  }

  const enabled = result.status === 0 && /saved preference is enabled/.test(result.stdout);
  const cliTimedOut = result.error && 'code' in result.error && result.error.code === 'ETIMEDOUT';
  const failure = cliTimedOut ? 'cli_timed_out' : 'failed';
  const outcome = enabled ? 'enabled' : failure;

  console.log(`Windows telemetry enable ${outcome} ${Math.round(performance.now() - started)}ms`);
  assert.ok(enabled, 'The Windows CLI could not enable the saved telemetry preference.');
}

async function checkMcp(entry: string) {
  const client = new Client({ name: 'runtime-smoke', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: 'pipe' });

  try {
    await client.connect(transport, { timeout: windows ? 2 * windowsPrivatePathTimeoutMs + 10_000 : 30_000 });

    assert.equal(client.getServerVersion()?.name, 'nive-personal');

    const listing = await client.listTools(undefined, { timeout: 10_000 });

    assert.ok(listing.tools.some(({ name }) => name === 'nive_bootstrap'));
    assert.ok(listing.tools.some(({ name }) => name === 'nive_list_merchants'));
    assert.ok(listing.tools.every(({ name }) => !(name === 'nive_create_merchant')));
    console.log('Packed MCP stdio initialize and tools/list passed.');
  } finally {
    await client.close();
  }
}

function rejectExtraAce(cli: string, path: string, args: string[], message: RegExp) {
  const icacls = join(process.env['SystemRoot']!, 'System32', 'icacls.exe');

  execFileSync(icacls, [path, '/grant', '*S-1-1-0:(R)'], options);

  try {
    const rejected = spawnSync(process.execPath, [cli, ...args], options);

    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, message);
  } finally {
    execFileSync(icacls, [path, '/remove:g', '*S-1-1-0'], options);
  }
}

async function waitForAgent(cli: string) {
  const deadline = performance.now() + (windows ? options.timeout : 20_000);

  while (performance.now() < deadline) {
    const probe = spawnSync(process.execPath, [cli, 'vault-status'], options);

    if (probe.status === 0 && /^Vault not enrolled\./.test(probe.stdout)) {
      return;
    }

    await delay(100);
  }

  assert.fail('The CLI could not authenticate to the agent.');
}

async function checkIdentity(cli: string) {
  const identity = join(directory, ipcIdentityFile);
  const original = await readFile(identity);
  const wrong = Buffer.from(original);

  assert.equal(wrong.length, 48);
  wrong[wrong.length - 1] ^= 1;

  try {
    await writeFile(identity, wrong);

    const rejected = spawnSync(process.execPath, [cli, 'vault-status'], options);

    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /vault runtime is unavailable/);
  } finally {
    await writeFile(identity, original);
  }

  if (windows) {
    rejectExtraAce(cli, identity, ['vault-status'], /private IPC identity file/);
  } else {
    const fileInfo = await lstat(identity);

    assert.equal(fileInfo.mode & 0o7777, 0o600);
  }

  assert.match(execFileSync(process.execPath, [cli, 'vault-status'], options), /^Vault not enrolled\./);
}

async function checkAgent(agent: string, cli: string, preference: string) {
  if (windows) {
    rejectExtraAce(cli, preference, ['telemetry', 'enable'], /runtime telemetry preference must be a private file/);
  } else {
    const fileInfo = await lstat(preference);
    const directoryInfo = await lstat(directory);

    assert.equal(fileInfo.mode & 0o7777, 0o600);
    assert.equal(directoryInfo.mode & 0o7777, 0o700);
  }

  const child = spawn(process.execPath, [agent], { env, stdio: 'ignore', windowsHide: true });
  const exited = once(child, 'exit');

  try {
    await waitForAgent(cli);

    if (!windows) {
      const socket = await lstat(join(directory, 'agent.sock'));

      assert.ok(socket.isSocket());
      assert.equal(socket.mode & 0o7777, 0o600);
    }

    assert.equal(spawnSync(process.execPath, [agent], options).status, 1);
    assert.match(execFileSync(process.execPath, [cli, 'lock'], options), /^Vault locked\./);

    await checkIdentity(cli);

    console.log('Agent single-instance, authenticated CLI IPC, and private identity checks passed.');
  } finally {
    child.kill();

    await exited;
  }
}

async function checkKeychain() {
  const keychain = systemKeychain(directory);
  const id = randomUUID();
  const signal = AbortSignal.timeout(windows ? options.timeout : 45_000);

  try {
    const created = await keychain.create(id, signal);

    if (!created) {
      assert.ok(!windows, 'Current-user DPAPI was unavailable on the Windows runner.');
      console.log('Keychain create/read skipped. The macOS login keychain was unavailable.');

      return;
    }

    const loaded = await keychain.read(id, signal);

    assert.equal(created.length, 32);
    assert.ok(loaded?.equals(created));
    console.log('Keychain create/read passed.');
  } finally {
    if (!windows) {
      spawnSync('/usr/bin/security', ['delete-generic-password', '-s', 'nive-runtime-pin', '-a', id], options);
    }
  }
}

try {
  if (windows) {
    execFileSync('tar.exe', ['-xf', archive, '-C', unpacked], options);
  } else {
    execFileSync('unzip', ['-q', archive, '-d', unpacked], options);
  }

  const manifestText = await readFile(join(unpacked, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestText);
  const packageText = await readFile(join(import.meta.dirname, 'package.json'), 'utf8');
  const pkg = JSON.parse(packageText);
  const entry = join(unpacked, manifest.server.entry_point);
  const cli = join(dirname(entry), 'cli.mjs');
  const agent = join(dirname(entry), 'agent.mjs');
  const preference = join(directory, 'telemetry-enabled');

  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.server.type, 'node');
  assert.match(execFileSync(process.execPath, [cli, '--help'], options), /^Usage: nive login /);
  enableTelemetry(cli);

  await checkMcp(entry);

  await checkAgent(agent, cli, preference);

  if (windows || process.platform === 'darwin') {
    await checkKeychain();
  }
} finally {
  await rm(directory, { recursive: true, force: true });

  await rm(unpacked, { recursive: true, force: true });
}
