import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { link, open, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { isPrivateFile, writePrivateFile } from './private-path';
import { runWindowsPowerShell } from './windows-powershell';

export type RuntimeKeychain = {
  read: (deviceId: string, signal: AbortSignal) => Promise<Buffer | undefined>;
  create: (deviceId: string, signal: AbortSignal) => Promise<Buffer | undefined>;
};

const service = 'nive-runtime-pin';

function canReachSecretService() {
  // A headless process without a session bus or a way to discover one can fall back immediately.
  return [process.env['DBUS_SESSION_BUS_ADDRESS'], process.env['XDG_RUNTIME_DIR'], process.env['DISPLAY']].some(
    Boolean,
  );
}

function run(file: string, args: string[], signal: AbortSignal, input?: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = execFile(file, args, { signal, timeout: 10_000, maxBuffer: 4096 }, (error, stdout) => {
      resolve(error ? undefined : stdout);
    });

    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

async function read(deviceId: string, signal: AbortSignal) {
  let output: string | undefined;

  if (process.platform === 'darwin') {
    const found = await run(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', deviceId, '-w'],
      signal,
    );

    output = found;
  } else if (process.platform === 'linux' && canReachSecretService()) {
    const found = await run('secret-tool', ['lookup', 'service', service, 'device', deviceId], signal);

    output = found;
  }

  const value = output?.trim();

  return value && /^[a-f0-9]{64}$/.test(value) ? Buffer.from(value, 'hex') : undefined;
}

const unixKeychain: RuntimeKeychain = {
  read,
  async create(deviceId, signal) {
    if (process.platform === 'linux' && !canReachSecretService()) {
      return undefined;
    }

    // An interrupted migration may already have stored a secret for this device.
    const existing = await read(deviceId, signal);

    if (existing) {
      return existing;
    }

    const secret = randomBytes(32);

    try {
      const encoded = secret.toString('hex');

      if (process.platform === 'darwin') {
        // security's interactive command reader accepts stdin. Only a UUID and hex enter the command.
        if (!/^[a-f0-9-]{36}$/i.test(deviceId)) {
          return undefined;
        }

        await run(
          '/usr/bin/security',
          ['-i'],
          signal,
          `add-generic-password -s ${service} -a ${deviceId} -w ${encoded}\n`,
        );
      } else if (process.platform === 'linux') {
        await run(
          'secret-tool',
          ['store', '--label=Nive runtime PIN', 'service', service, 'device', deviceId],
          signal,
          encoded,
        );
      }

      // Interactive security can exit successfully after an individual command failed.
      const saved = await read(deviceId, signal);

      return saved;
    } finally {
      secret.fill(0);
    }
  },
};

const dpapi = `
Add-Type -AssemblyName System.Security
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$value = [Console]::In.ReadToEnd()
`;
const protect = `${dpapi}
$inputBytes = [Text.Encoding]::ASCII.GetBytes($value)
[Console]::WriteLine([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($inputBytes, $null, $scope)))
`;
const unprotect = `${dpapi}
$inputBytes = [Convert]::FromBase64String($value)
[Console]::WriteLine([Text.Encoding]::ASCII.GetString([Security.Cryptography.ProtectedData]::Unprotect($inputBytes, $null, $scope)))
`;
const base64 = /^[A-Za-z0-9+/]+={0,2}$/;

async function readEncrypted(path: string, signal: AbortSignal): Promise<string | undefined> {
  const file = await open(path, 'r');

  try {
    const info = await file.stat();
    const privateFile = await isPrivateFile(path, info, signal);

    if (info.size > 4096 || !privateFile) {
      return undefined;
    }

    const encrypted = await file.readFile('utf8');

    return encrypted;
  } finally {
    await file.close();
  }
}

export function systemKeychain(directory: string): RuntimeKeychain {
  if (process.platform !== 'win32') {
    return unixKeychain;
  }

  function secretPath(deviceId: string) {
    if (!/^[a-f0-9-]{36}$/i.test(deviceId)) {
      throw new Error('invalid_device');
    }

    return join(directory, `keychain-${deviceId.toLowerCase()}.dpapi`);
  }

  async function readWindowsSecret(deviceId: string, signal: AbortSignal): Promise<Buffer | undefined> {
    try {
      const encrypted = await readEncrypted(secretPath(deviceId), signal);

      if (!encrypted || !base64.test(encrypted)) {
        return undefined;
      }

      const result = await runWindowsPowerShell(unprotect, encrypted, { signal });

      return result.status === 'ok' && /^[a-f0-9]{64}$/.test(result.stdout)
        ? Buffer.from(result.stdout, 'hex')
        : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    read: readWindowsSecret,
    async create(deviceId, signal) {
      const existing = await readWindowsSecret(deviceId, signal);

      if (existing) {
        return existing;
      }

      const secret = randomBytes(32);
      const temporary = join(directory, `.${randomUUID()}.dpapi`);

      try {
        const path = secretPath(deviceId);
        const result = await runWindowsPowerShell(protect, secret.toString('hex'), { signal });

        if (result.status !== 'ok' || !base64.test(result.stdout) || signal.aborted) {
          return undefined;
        }

        await writePrivateFile(temporary, result.stdout, signal);

        signal.throwIfAborted();

        // A concurrent creator may have published the secret first.
        await link(temporary, path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') {
            throw error;
          }
        });

        const saved = await readWindowsSecret(deviceId, signal);

        return saved;
      } catch {
        return undefined;
      } finally {
        secret.fill(0);

        await rm(temporary, { force: true }).catch(() => undefined);
      }
    },
  };
}

export async function excludeRuntimeBackup(directory: string, signal: AbortSignal) {
  if (process.platform === 'darwin') {
    await run('/usr/bin/tmutil', ['addexclusion', directory], signal);
  }
}
