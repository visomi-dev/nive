import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';

import { assertPortAvailable, resolvePorts } from '../../libs/development/testing/src/lib/ports.cjs';

try {
  const [service, command, ...args] = process.argv.slice(2);
  const { ports } = resolvePorts();
  const framework = ['site', 'app', 'auth', 'vault'].includes(service);
  const { values } = parseArgs({
    args: framework ? args : [],
    options: { host: { type: 'string' }, port: { type: 'string' } },
    strict: false,
    allowPositionals: true,
  });
  const port = Number(values.port ?? process.env.PORT ?? ports[service]);
  const host = values.host ?? (process.env.HOST || '127.0.0.1');

  if (!Object.hasOwn(ports, service) || !command || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid development server or port. Check PORT and DEV_PORT_BASE.');
  }

  await assertPortAvailable(port, host);

  if (framework && values.host === undefined) {
    args.push('--host', host);
  }

  if (framework && values.port === undefined) {
    args.push('--port', String(port));
  }

  const vaultOrigin =
    service === 'api' || service === 'realtime'
      ? process.env.VAULT_ORIGIN || `http://vault.nive.localhost:${port}`
      : process.env.VAULT_ORIGIN;
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      HOST: host,
      PORT: String(port),
      AUTH_ORIGIN: process.env.AUTH_ORIGIN || `http://auth.nive.localhost:${port}`,
      ...(vaultOrigin && { VAULT_ORIGIN: vaultOrigin }),
    },
  });

  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');

  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  child.once('error', (error) => {
    console.error(error.message);
  });
  child.once('close', (code) => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    process.exitCode = code ?? 1;
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
