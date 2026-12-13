import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

export function fixtureMcpTransport(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env: { ...getDefaultEnvironment(), ...env }, windowsHide: true });
  const spawned = once(child, 'spawn');
  const invalidOutput = new AbortController();
  const rejectOutput = () => invalidOutput.abort(new Error('MCP stdout contains invalid JSON-RPC output'));
  const closed = new Promise<true>((resolve) => {
    child.once('close', () => {
      transport.onclose?.();
      resolve(true);
    });
  });
  let closing: Promise<void> | undefined;
  let pending = '';

  async function stopProcess(): Promise<void> {
    child.stdin.end();

    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      const exited = await Promise.race([closed, delay(2000, false, { ref: false })]);

      if (exited) {
        return;
      }

      child.kill(signal);
    }

    const exited = await Promise.race([closed, delay(2000, false, { ref: false })]);

    if (!exited) {
      throw new Error('MCP stdio process did not exit');
    }
  }

  const stop = () => (closing ??= stopProcess());
  const transport: Transport = {
    async start() {
      try {
        await spawned;
      } catch {
        throw new Error('MCP stdio process failed to start');
      }
    },
    send: (message) =>
      new Promise<void>((resolve, reject) => {
        child.stdin.write(serializeMessage(message), (error) => {
          if (error) {
            reject(new Error('MCP stdio write failed'));
          } else {
            resolve();
          }
        });
      }),
    // The SDK starts cleanup without awaiting it when initialization fails.
    close: () => stop().catch(() => undefined),
  };

  child.on('error', () => transport.onerror?.(new Error('MCP stdio process failed')));
  child.stdin.on('error', () => transport.onerror?.(new Error('MCP stdio write failed')));
  child.stdout.on('error', rejectOutput);
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (invalidOutput.signal.aborted) {
      return;
    }

    const lines = (pending + chunk).split('\n');

    // Leave an unterminated fragment for the next chunk. Process exit can interrupt a write.
    pending = lines.pop()!;

    for (const line of lines) {
      let message: ReturnType<typeof deserializeMessage>;

      try {
        message = deserializeMessage(line);
      } catch {
        rejectOutput();

        return;
      }

      transport.onmessage?.(message);
    }
  });

  return Object.assign(transport, {
    child,
    invalidOutput: invalidOutput.signal,
    stop,
  });
}
