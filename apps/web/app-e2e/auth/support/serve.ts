import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { open, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';

import { generateVAPIDKeys } from 'web-push';
import { workspaceRoot } from '@nx/devkit';
import { syntheticJaegerTrace } from '@visomi-stack/dev-testing';
import { resolvePorts } from '@visomi-stack/dev-testing/ports';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { testBackupS3 } from '@visomi-stack/dev-testing/s3';

import { authFixtureSessionSecret, gatewayCaptureFiles } from './auth-fixture-config';
import { captureGatewayOutput, watchGatewayLifecycle } from './gateway-capture';

const noop = () => undefined;

// Playwright can close either console pipe before the fixture receives its shutdown signal.
process.stdout.on('error', noop);
process.stderr.on('error', noop);

async function stopGateway(child: ChildProcess, closed: Promise<boolean>): Promise<boolean> {
  const deadline = new AbortController();

  try {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }

    // Leave time to stop Compose within Playwright's 60-second grace period.
    const cleanExit = await Promise.race([closed, delay(10_000, undefined, { signal: deadline.signal })]);

    if (cleanExit === undefined) {
      child.kill('SIGKILL');
    }

    return cleanExit === true;
  } finally {
    deadline.abort();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  }
}

async function stopGatewayForRestart(child: ChildProcess, closed: Promise<boolean>) {
  const clean = await stopGateway(child, closed);

  if (!clean) {
    throw new Error('isolated_auth_gateway_restart_failed');
  }
}

async function serve(): Promise<void> {
  const directory = process.env['E2E_TELEMETRY_DIR'];

  if (!directory) {
    throw new Error('isolated_auth_directory_required');
  }

  const { ports } = resolvePorts();
  let postgres: Awaited<ReturnType<typeof testPostgres>> | undefined;
  let child: ChildProcess | undefined;
  let childClosed: Promise<boolean> | undefined;
  let otlp: Server | undefined;
  const captures: FileHandle[] = [];
  const temporaryCaptures: string[] = [];
  const openGatewayCapture = async (name: string) => {
    const path = join(directory, name);
    const file = await open(path, 'w', 0o600);

    captures.push(file);
    temporaryCaptures.push(path);

    return file;
  };
  const controller = new AbortController();
  const { signal } = controller;
  let stage = 'postgres';
  let resolveStopped: () => void = noop;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  const stop = () => {
    controller.abort();
    resolveStopped();
  };

  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.stdin.once('end', stop);
  process.stdin.resume();

  try {
    const resource = await testPostgres(join(directory, 'postgres.json'), 'web-gateway', signal);

    postgres = resource;
    signal.throwIfAborted();
    stage = 's3';
    const s3 = await testBackupS3(postgres.compose, signal);

    signal.throwIfAborted();
    stage = 'receivers';

    await writeFile(join(directory, 's3.json'), JSON.stringify({ endpoint: s3.endpoint }));

    await writeFile(join(directory, 'database.json'), JSON.stringify({ url: postgres.url }));

    await writeFile(join(directory, 'mailbox.jsonl'), '', { mode: 0o600 });

    const gatewayLog = await openGatewayCapture(gatewayCaptureFiles.stdout);
    const gatewayErrors = await openGatewayCapture(gatewayCaptureFiles.stderr);
    const traceCapture = await openGatewayCapture(gatewayCaptureFiles.traces);

    const authorization = `Basic ${Buffer.from('gateway:synthetic-auth-ui-receiver').toString('base64')}`;
    let recorded = false;

    const receiveTrace = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      if (request.url !== '/v1/traces' || request.headers.authorization !== authorization) {
        request.resume();
        response.writeHead(401).end();

        return;
      }

      const chunks: Buffer[] = [];

      for await (const chunk of request) {
        chunks.push(chunk);
      }

      const bytes = Buffer.concat(chunks);
      const payload = request.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes;

      // Keep each real export intact for privacy assertions in the isolated auth fixture.
      appendFileSync(traceCapture.fd, `${JSON.stringify(payload.toString('base64'))}\n`);

      if (!recorded && payload.includes('http.request')) {
        await writeFile(join(directory, 'otlp-http-span.txt'), 'http.request');

        recorded = true;
      }

      response.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
    };

    otlp = createServer((request, response) => {
      const query = new URL(request.url!, 'http://127.0.0.1');

      if (query.pathname === '/api/v3/traces') {
        const operation = query.searchParams.get('query.operationName');

        if (
          operation === 'http.request' ||
          operation === 'frontend.flow' ||
          operation === 'frontend.product.flow' ||
          operation === 'frontend.product.usage' ||
          operation === 'agent.runtime'
        ) {
          const traces = [syntheticJaegerTrace(operation)];

          if (operation === 'http.request') {
            traces.push(syntheticJaegerTrace(operation, undefined, 'household.invite.create'));
          }

          response.end(traces.map((trace) => JSON.stringify(trace)).join('\n'));
        } else {
          response.writeHead(404).end(JSON.stringify({ error: { message: 'No traces found' } }));
        }

        return;
      }

      receiveTrace(request, response).catch(() => response.destroy());
    });

    const listening = once(otlp, 'listening');

    otlp.listen(0, '127.0.0.1');

    await listening;

    signal.throwIfAborted();
    const otlpPort = (otlp.address() as AddressInfo).port;

    const gatewayArgs = [
      '--import',
      './apps/web/app-e2e/auth/support/s3-virtual-host.ts',
      '--import',
      './apps/web/app-e2e/auth/support/network-gate.ts',
      '--import',
      './apps/web/app-e2e/auth/support/google-double.ts',
      '--import',
      './libs/backend/shared/tests/support/mail-double.ts',
      'dist/apps/web/gateway/main.js',
    ];

    const webPush = generateVAPIDKeys();

    stage = 'gateway';
    const captureFailed = () => {
      process.stderr.write('isolated_auth_gateway_capture_failed\n');
      process.exitCode = 1;
      stop();
    };

    const startGateway = (apiEntry: string) => {
      const gateway = spawn(process.execPath, gatewayArgs, {
        cwd: workspaceRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          NODE_ENV: 'test',
          E2E_TELEMETRY_ISOLATION: 'true',
          E2E_OFFLINE_GATE_DIR: directory,
          HOST: '127.0.0.1',
          PORT: String(ports.e2eAuth),
          DATABASE_URL: resource.url,
          REALTIME_REDIS_URL: '',
          SITE_ORIGIN: `http://www.nive.localhost:${ports.e2eAuth}`,
          AUTH_ORIGIN: `http://auth.nive.localhost:${ports.e2eAuth}`,
          APEX_ORIGIN: `http://nive.localhost:${ports.e2eAuth}`,
          VAULT_ORIGIN: `http://vault.nive.localhost:${ports.e2eAuth}`,
          SESSION_SECRET: authFixtureSessionSecret,
          WEB_PUSH_PUBLIC_KEY: webPush.publicKey,
          WEB_PUSH_PRIVATE_KEY: webPush.privateKey,
          PAYMENT_REMINDERS: 'on',
          AUTH_TRUST_PROXY: '127.0.0.1',
          GOOGLE_AUTH_CLIENT_ID: 'nive-e2e-synthetic.apps.googleusercontent.com',
          GOOGLE_AUTH_CLIENT_SECRET: 'nive-e2e-synthetic-google-secret',
          AUTH_TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url'),
          SMTP_HOST: '127.0.0.1',
          SMTP_PORT: '2525',
          TEST_MAILBOX_PATH: join(directory, 'mailbox.jsonl'),
          SMTP_FROM: 'auth@example.test',
          SMTP_ALLOW_INSECURE_LOCAL: 'true',
          SMTP_SECURE: 'false',
          SMTP_USER: '',
          SMTP_PASSWORD: '',
          ...s3.environment,
          PRIVATE_S3_ENDPOINT: 'https://t3.storageapi.dev',
          API_APP_PATH: apiEntry,
          SITE_APP_PATH: '',
          APPLICATION_APP_PATH: process.env['E2E_ORIGIN_WEB_ENTRY'] ?? '',
          OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${otlpPort}`,
          OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
          OTEL_EXPORTER_OTLP_HEADERS: `authorization=${encodeURIComponent(authorization)}`,
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
          OTEL_EXPORTER_OTLP_TRACES_HEADERS: '',
          OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: '',
          JAEGER_QUERY_URL: `http://127.0.0.1:${otlpPort}`,
          JAEGER_QUERY_USERNAME: '',
          JAEGER_QUERY_PASSWORD: '',
        },
      });

      captureGatewayOutput(gateway.stdout, gatewayLog, captureFailed);
      captureGatewayOutput(gateway.stderr, gatewayErrors, captureFailed);
      const lastLifecycleEvent = watchGatewayLifecycle(gateway.stdout);

      const closed = new Promise<boolean>((resolve) => {
        gateway.once('error', noop);
        gateway.once('close', (code, terminationSignal) => {
          if (!signal.aborted && !restarting) {
            process.stderr.write(
              `isolated_auth_gateway_exited code=${code ?? 'none'} signal=${terminationSignal ?? 'none'} event=${lastLifecycleEvent()}\n`,
            );
          }

          resolve(code === 0 && terminationSignal === null);
        });
      });

      return { gateway, closed };
    };

    const originalApi = process.env['E2E_ORIGIN_API_ENTRY'];
    const startsCurrent = process.env['E2E_RELEASE_ROLLBACK'] === 'true';
    let restarting = false;
    let requestRestart: () => void = noop;
    const restartGateway = () => requestRestart();

    if (originalApi) {
      process.on('SIGHUP', restartGateway);

      await writeFile(join(directory, 'gateway-owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    }

    const runGateway = async () => {
      let entry = startsCurrent ? '' : (originalApi ?? '');

      for (;;) {
        const restart = new Promise<'restart'>((resolve) => {
          requestRestart = () => resolve('restart');
        });

        ({ gateway: child, closed: childClosed } = startGateway(entry));
        const event = await Promise.race([stopped, childClosed, restart]);

        if (event !== 'restart' || signal.aborted) {
          break;
        }

        restarting = true;

        await stopGatewayForRestart(child, childClosed);

        signal.throwIfAborted();
        restarting = false;
        entry = entry ? '' : originalApi!;
      }
    };

    try {
      await runGateway();
    } finally {
      process.off('SIGHUP', restartGateway);
    }

    if (!signal.aborted) {
      throw new Error('isolated_auth_gateway_exited');
    }
  } catch {
    if (!signal.aborted) {
      process.stderr.write(`isolated_auth_ui_startup_failed (${stage})\n`);
      process.exitCode = 1;
    }
  } finally {
    try {
      const gatewayStopped = await (child && childClosed ? stopGateway(child, childClosed).catch(() => false) : true);
      const composeCleanup = Promise.allSettled([postgres?.stop()]);
      const receivers = await Promise.allSettled([
        otlp &&
          new Promise<void>((resolve) => {
            otlp!.close(() => resolve());
            otlp!.closeAllConnections();
          }),
      ]);
      const closed = await Promise.allSettled(captures.map((capture) => capture.close()));
      const removed = await Promise.allSettled(temporaryCaptures.map((path) => rm(path, { force: true })));
      const compose = await composeCleanup;

      if (
        !gatewayStopped ||
        [...compose, ...receivers, ...closed, ...removed].some(({ status }) => status === 'rejected')
      ) {
        process.stderr.write('isolated_auth_ui_cleanup_failed\n');
        process.exitCode = 1;
      }
    } finally {
      process.stdin.off('end', stop);
      process.stdin.pause();
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  }
}
void serve().catch(() => {
  process.stderr.write('isolated_auth_ui_fixture_failed\n');
  process.exitCode = 1;
});
