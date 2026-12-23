import { execFile, type ExecFileException } from 'node:child_process';
import { win32 } from 'node:path';

export function windowsPowerShellCommand(script: string) {
  const systemRoot = process.env['SystemRoot'];

  if (!systemRoot || !win32.isAbsolute(systemRoot)) {
    return undefined;
  }

  const executable = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = Buffer.from(`$ErrorActionPreference = 'Stop'\n${script}`, 'utf16le').toString('base64');
  // Let Windows PowerShell construct its module path when launched from PowerShell 7.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'));

  return { executable, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command], env };
}

type PowerShellResult =
  | { status: 'ok'; stdout: string }
  | { status: 'exited'; code: number }
  | { status: 'timed_out' | 'start_failed' | 'aborted' | 'output_limit' | 'input_failed' | 'failed' };

export async function runWindowsPowerShell(
  script: string,
  input: string,
  { signal, timeoutMs = 10_000 }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<PowerShellResult> {
  if (signal?.aborted) {
    return { status: 'aborted' };
  }

  const command = windowsPowerShellCommand(script);

  if (!command) {
    return { status: 'start_failed' };
  }

  const deadline = AbortSignal.timeout(timeoutMs);

  try {
    const result = await new Promise<PowerShellResult>((resolve) => {
      let failure: ExecFileException | null = null;
      let stdout = '';
      const child = execFile(
        command.executable,
        command.args,
        {
          env: command.env,
          windowsHide: true,
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          maxBuffer: 4096,
        },
        (error, output) => {
          failure = error;
          stdout = output;
        },
      );
      let inputFailed = !child.stdin;

      child.stdin?.on('error', () => {
        inputFailed = true;
      });
      child.stdin?.end(input, 'utf8');

      // An abort can call back before PowerShell has stopped touching the filesystem.
      child.once('close', () => {
        if (!child.pid) {
          resolve({ status: 'start_failed' });
        } else if (signal?.aborted) {
          resolve({ status: 'aborted' });
        } else if (failure?.code === 'ABORT_ERR' && deadline.aborted) {
          resolve({ status: 'timed_out' });
        } else if (failure?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve({ status: 'output_limit' });
        } else if (inputFailed) {
          resolve({ status: 'input_failed' });
        } else if (failure) {
          resolve(typeof failure.code === 'number' ? { status: 'exited', code: failure.code } : { status: 'failed' });
        } else {
          resolve({ status: 'ok', stdout: stdout.trim() });
        }
      });
    });

    return result;
  } catch {
    return { status: 'start_failed' };
  }
}
