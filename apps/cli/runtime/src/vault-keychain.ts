import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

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

export const systemKeychain: RuntimeKeychain = {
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

export async function excludeRuntimeBackup(directory: string, signal: AbortSignal) {
  if (process.platform === 'darwin') {
    await run('/usr/bin/tmutil', ['addexclusion', directory], signal);
  }
}
