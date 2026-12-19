import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';

import { checkoutRoot } from './ports.cjs';

const preload = join(checkoutRoot, 'libs/development/testing/src/lib/http-child-preload.cjs');

export async function startHttpChild(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  const child = spawn(process.execPath, ['--require', preload, ...args], {
    cwd: options.cwd,
    env: { ...options.env, HOST: '127.0.0.1', PORT: options.env['PORT'] ?? '0' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const closed = once(child, 'close') as Promise<[code: number | null, signal: NodeJS.Signals | null]>;
  let stdout = '';
  let stderr = '';

  // The spawn overload with an IPC descriptor does not infer the two piped streams.
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });

  const cleanup = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }

    await closed;
  };

  try {
    const port = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(5000) }).then(([boundPort]) => boundPort as number),
      closed.then(() => undefined),
    ]);

    if (port === undefined) {
      throw new Error('HTTP child closed before readiness');
    }

    return {
      child,
      closed,
      cleanup,
      origin: `http://127.0.0.1:${port}`,
      get stdout() {
        return stdout;
      },
      get stderr() {
        return stderr;
      },
    };
  } catch (cause) {
    await cleanup().catch(() => undefined);

    throw new Error(
      `HTTP child startup failed (code=${child.exitCode}, signal=${child.signalCode})\nstderr:\n${stderr}`,
      {
        cause,
      },
    );
  }
}
