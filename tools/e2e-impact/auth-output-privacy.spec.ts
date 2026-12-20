import { spawn } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { expect, test, vi } from 'vitest';

import { gatewayCaptureFiles } from '../../apps/web/app/e2e/auth/support/auth-fixture-config';
import { captureGatewayOutput, watchGatewayLifecycle } from '../../apps/web/app/e2e/auth/support/gateway-capture';
import { connectRuntimeMcp, runtimeProcess } from '../../apps/web/app/e2e/auth/support/runtime';

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcess>();

  return { ...original, spawn: vi.fn(original.spawn) };
});

const pairingOutput = 'Approve at: https://synthetic.example.test/pair?token=private\nPairing code: 125467\n';
const invalidMcpOutput = 'MCP stdout contains invalid JSON-RPC output';

test('keeps every gateway byte in the private captures without forwarding either stream', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'auth-output-privacy-'));
  const failed = vi.fn();

  try {
    for (const name of [gatewayCaptureFiles.stdout, gatewayCaptureFiles.stderr]) {
      const source = new PassThrough();
      const path = join(directory, name);
      const file = await open(path, 'w', 0o600);
      const stdout = vi.spyOn(process.stdout, 'write');
      const stderr = vi.spyOn(process.stderr, 'write');

      try {
        captureGatewayOutput(source, file, failed);
        source.write(pairingOutput);
        source.end(Buffer.from([0x80, 0x00, 0xff]));

        expect(stdout).not.toHaveBeenCalled();
        expect(stderr).not.toHaveBeenCalled();
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();

        await file.close();
      }

      const bytes = await readFile(path);

      expect(bytes).toEqual(Buffer.concat([Buffer.from(pairingOutput), Buffer.from([0x80, 0x00, 0xff])]));
    }

    expect(failed).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test('tracks only recognised gateway lifecycle events across stdout chunks', async () => {
  const source = new PassThrough();
  const lastEvent = watchGatewayLifecycle(source);
  const ended = once(source, 'end');

  expect(lastEvent()).toBe('none');
  source.write('{"service":"web-gateway","msg":"runtime.started","event":"runtime.');
  source.write('started"}\n');
  expect(lastEvent()).toBe('runtime.started');

  source.write('{"service":"web-gateway","msg":"runtime.failed","event":"runtime.failed","private":"synthetic"}\n');
  source.write('{"service":"web-gateway","msg":"synthetic-private","event":"synthetic-private"}\n');
  source.end(pairingOutput);

  await ended;

  expect(lastEvent()).toBe('runtime.failed');
});

test('reports a failing runtime CLI exit code without its captured stdout or stderr', async () => {
  const child = spawn(process.execPath, [
    '--eval',
    `process.stdout.write(${JSON.stringify(pairingOutput)}); process.stderr.write('synthetic private stderr'); process.exitCode = 7;`,
  ]);

  vi.mocked(spawn).mockReturnValueOnce(child);

  const command = runtimeProcess({}, ['login']);
  const failure = await command.success().catch((error: Error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain('Runtime CLI exited with code 7 (output redacted)');
  expect(String(failure)).not.toMatch(/synthetic\.example\.test|125467|synthetic private stderr/);
  expect(command.output()).toContain(pairingOutput);
});

function stubMcp({ initial = '', final = '', callOutput = '', protocolVersion = '' } = {}) {
  const child = spawn(process.execPath, [
    '--eval',
    `
      const input = require('node:readline').createInterface({input: process.stdin});
      process.stdout.write(${JSON.stringify(initial)});
      input.on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {
            protocolVersion: ${JSON.stringify(protocolVersion)} || params.protocolVersion,
            capabilities: {}, serverInfo: {name: 'synthetic', version: '1.0.0'}
          } }) + '\\n');
        }
        if (method === 'tools/call') {
          require('node:fs').writeSync(1, ${JSON.stringify(callOutput)});
          process.kill(process.pid, 'SIGKILL');
        }
      });
      input.on('close', () => process.stdout.write(${JSON.stringify(final)}));
    `,
  ]);

  vi.mocked(spawn).mockReturnValueOnce(child);

  return child;
}

test.each([
  { name: 'plain text', initial: pairingOutput },
  { name: 'JSON outside the protocol', initial: '{"token":"synthetic-private"}\n' },
  { name: 'an empty line', initial: '\n' },
])('rejects $name on MCP stdout during initialization', async ({ initial }) => {
  stubMcp({ initial });

  await expect(connectRuntimeMcp({})).rejects.toMatchObject({ message: invalidMcpOutput });
});

test('preserves the MCP initialization error when cleanup fails', async () => {
  const child = stubMcp({ protocolVersion: 'synthetic-unsupported' });
  const closed = once(child, 'close');
  const end = vi.spyOn(child.stdin, 'end').mockImplementation(() => {
    throw new Error('MCP stdio process did not exit');
  });

  try {
    await expect(connectRuntimeMcp({})).rejects.toMatchObject({
      message: "Server's protocol version is not supported: synthetic-unsupported",
    });

    expect(end).toHaveBeenCalled();
  } finally {
    end.mockRestore();
    child.stdin.end();

    await closed;
  }
});

test('rejects a complete invalid MCP stdout line written during shutdown', async () => {
  stubMcp({ final: 'synthetic private output before EOF\n' });

  const mcp = await connectRuntimeMcp({});

  await expect(mcp.close()).rejects.toMatchObject({ message: invalidMcpOutput });
});

test('rejects an in-flight call as a closed connection when MCP exits mid-line', async () => {
  stubMcp({ callOutput: '{"jsonrpc":"2.0",' });

  const mcp = await connectRuntimeMcp({});

  try {
    await expect(mcp.call('synthetic')).rejects.toMatchObject({ message: /Connection closed/ });
  } finally {
    await mcp.close();
  }
});

test('accepts a clean MCP connection and shutdown', async () => {
  stubMcp();

  const mcp = await connectRuntimeMcp({});

  await mcp.close();
});
