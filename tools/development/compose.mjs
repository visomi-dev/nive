import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { checkoutRoot, resolvePorts } from '../../libs/development/testing/src/lib/ports.cjs';

try {
  const envFile = join(checkoutRoot, '.env');

  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }

  const { composeProject, ports } = resolvePorts();
  const env = {
    ...process.env,
    COMPOSE_PROJECT_NAME: composeProject,
    APP_PORT: process.env.APP_PORT ?? String(ports.dev),
    MAILPIT_PORT: process.env.MAILPIT_PORT ?? String(ports.mailpit),
    POSTGRES_PORT: process.env.POSTGRES_PORT ?? String(ports.postgres),
    REDIS_PORT: process.env.REDIS_PORT ?? String(ports.redis),
    MINIO_PORT: process.env.MINIO_PORT ?? String(ports.minio),
    MINIO_CONSOLE_PORT: process.env.MINIO_CONSOLE_PORT ?? String(ports.minioConsole),
  };

  env.APP_ORIGIN ||= `http://app.nive.localhost:${env.APP_PORT}`;
  env.AUTH_ORIGIN ||= `http://auth.nive.localhost:${env.APP_PORT}`;

  env.SITE_ORIGIN ||= `http://www.nive.localhost:${env.APP_PORT}`;
  env.VAULT_ORIGIN ||= `http://vault.nive.localhost:${env.APP_PORT}`;
  env.LEGACY_ORIGIN ||= `http://legacy.nive.localhost:${env.APP_PORT}`;

  const args = process.argv.slice(2);
  const result = spawnSync('podman', ['compose', '-p', composeProject, '-f', 'compose.yaml', ...args], {
    cwd: checkoutRoot,
    env,
    stdio: 'inherit',
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0 && args.includes('up')) {
    console.error('If a published port is occupied, set DEV_PORT_BASE to a free port block and retry.');
  }

  process.exitCode = result.status ?? 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
