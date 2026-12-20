import { execFile } from 'node:child_process';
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

export function runWindowsPowerShell(script: string, input: string, signal?: AbortSignal): Promise<string | undefined> {
  const command = windowsPowerShellCommand(script);

  if (!command) {
    return Promise.resolve(undefined);
  }

  return new Promise((resolve) => {
    const child = execFile(
      command.executable,
      command.args,
      { env: command.env, windowsHide: true, signal, timeout: 10_000, maxBuffer: 4096 },
      (error, stdout) => resolve(error ? undefined : stdout.trim()),
    );

    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input, 'utf8');
  });
}
