import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { open, writeFile, type FileHandle } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

import { workspaceRoot } from '@nx/devkit';
import { SMTPServer } from 'smtp-server';
import { resolvePorts } from '@visomi-stack/dev-testing/ports';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { testBackupS3 } from '@visomi-stack/dev-testing/s3';

import { authFixtureSessionSecret } from './auth-fixture-config';

const noop = () => undefined;

async function forwardGatewayOutput(source: Readable, destination: Writable, capture: FileHandle): Promise<void> {
  for await (const chunk of source) {
    appendFileSync(capture.fd, chunk);

    await new Promise<void>((resolve, reject) => {
      destination.write(chunk, (error) => {
        if (error) {
          reject(error);

          return;
        }

        resolve();
      });
    });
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
  let childClosed: Promise<void> | undefined;
  let gatewayOutput = Promise.resolve<PromiseSettledResult<void>[]>([]);
  let smtp: SMTPServer | undefined;
  let otlp: Server | undefined;
  const captures: FileHandle[] = [];
  const openCapture = async (name: string) => {
    const file = await open(join(directory, name), 'a');

    captures.push(file);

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

    const capture = await openCapture('mailbox.jsonl');
    const gatewayLog = await openCapture('gateway.log');
    const traceCapture = await openCapture('otlp-traces.jsonl');

    smtp = new SMTPServer({
      logger: false,
      disabledCommands: ['AUTH', 'STARTTLS'],
      onData(stream, session, callback) {
        let raw = '';

        stream.on('data', (chunk) => {
          raw += String(chunk);
        });
        stream.on('end', () => {
          const entry = `${JSON.stringify({ to: session.envelope.rcptTo[0].address, raw })}\n`;

          try {
            // Publish the message before acknowledging SMTP. The pre-opened fixture file avoids a separate async open.
            appendFileSync(capture.fd, entry);
          } catch {
            callback(new Error('synthetic_mail_unavailable'));

            return;
          }

          callback();
        });
      },
    });

    await new Promise<void>((resolve, reject) => {
      smtp!.once('error', reject);
      smtp!.listen(0, '127.0.0.1', () => {
        smtp!.off('error', reject);
        resolve();
      });
    });

    const smtpPort = ((smtp as unknown as { server: Server }).server.address() as { port: number }).port;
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

      const payload = Buffer.concat(chunks);

      // Keep each real export intact for privacy assertions in the isolated auth fixture.
      appendFileSync(traceCapture.fd, `${JSON.stringify(payload.toString('base64'))}\n`);

      if (!recorded && payload.includes('http.request')) {
        await writeFile(join(directory, 'otlp-http-span.txt'), 'http.request');

        recorded = true;
      }

      response.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
    };

    otlp = createServer((request, response) => {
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
      'dist/apps/web/gateway/main.js',
    ];

    stage = 'gateway';
    child = spawn(process.execPath, gatewayArgs, {
      cwd: workspaceRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        NODE_ENV: 'test',
        E2E_OFFLINE_GATE_DIR: directory,
        HOST: '127.0.0.1',
        PORT: String(ports.e2eAuth),
        DATABASE_URL: postgres.url,
        REALTIME_REDIS_URL: '',
        AUTH_ORIGIN: `http://localhost:${ports.e2eAuth}`,
        AUTH_RP_ID: 'localhost',
        SESSION_SECRET: authFixtureSessionSecret,
        AUTH_TRUST_PROXY: '127.0.0.1',
        GOOGLE_AUTH_CLIENT_ID: '',
        AUTH_TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url'),
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(smtpPort),
        SMTP_FROM: 'auth@example.test',
        SMTP_ALLOW_INSECURE_LOCAL: 'true',
        SMTP_SECURE: 'false',
        SMTP_USER: '',
        SMTP_PASSWORD: '',
        ...s3.environment,
        PRIVATE_S3_ENDPOINT: 'https://t3.storageapi.dev',
        API_APP_PATH: '',
        SITE_APP_PATH: '',
        APPLICATION_APP_PATH: '',
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${otlpPort}`,
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
        OTEL_EXPORTER_OTLP_HEADERS: `authorization=${encodeURIComponent(authorization)}`,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: '',
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: '',
      },
    });
    childClosed = new Promise<void>((resolve) => {
      child!.once('error', noop);
      child!.once('close', () => resolve());
    });
    gatewayOutput = Promise.allSettled([
      forwardGatewayOutput(child.stdout!, process.stdout, gatewayLog),
      forwardGatewayOutput(child.stderr!, process.stderr, gatewayLog),
    ]);

    await Promise.race([stopped, childClosed]);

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
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }

      await childClosed;

      const output = await gatewayOutput;
      const cleanup = await Promise.allSettled([
        smtp && new Promise<void>((resolve) => smtp!.close(resolve)),
        otlp && new Promise<void>((resolve) => otlp!.close(() => resolve())),
        postgres?.stop(),
      ]);
      const closed = await Promise.allSettled(captures.map((capture) => capture.close()));

      if ([...output, ...cleanup, ...closed].some(({ status }) => status === 'rejected')) {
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
