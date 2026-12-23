import { type ExecFileException } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { type Stats } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isPrivateFile, openNewPrivateFile, requirePrivateDirectory, runtimeDirectory } from './private-path';
import { runWindowsPowerShell } from './windows-powershell';

const { execFile, stdin } = vi.hoisted(() => ({
  execFile: vi.fn(),
  stdin: { end: vi.fn() },
}));

vi.mock('node:child_process', () => ({ execFile }));

type Reply = (error: ExecFileException | null, stdout: string) => void;

function reply(stdout: string, error: ExecFileException | null = null, { started = true, inputFailed = false } = {}) {
  execFile.mockImplementationOnce((_file, _args, _options, callback: Reply) => {
    const input = Object.assign(new EventEmitter(), stdin);
    const child = Object.assign(new EventEmitter(), { stdin: input, pid: started ? 123 : undefined });

    queueMicrotask(() => {
      if (inputFailed) {
        input.emit('error', new Error('raw stdin error'));
      }

      callback(error, stdout);
      child.emit('close');
    });

    return child;
  });
}

function pendingAbort() {
  let finish!: () => void;

  execFile.mockImplementationOnce((_file, _args, { signal }: { signal: AbortSignal }, callback: Reply) => {
    const child = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), stdin), pid: 123 });

    finish = () => child.emit('close');
    signal.addEventListener(
      'abort',
      () => callback(Object.assign(new Error('raw abort reason'), { code: 'ABORT_ERR' }), 'private'),
      { once: true },
    );

    return child;
  });

  return () => finish();
}

describe('Windows private paths', () => {
  const platform = process.platform;
  const directory = String.raw`C:\Users\test\AppData\Local\Nive\runtime`;
  const file = directory + String.raw`\account-session.json`;
  const fileInfo = { isFile: () => true } as Stats;

  beforeEach(() => {
    vi.clearAllMocks();
    execFile.mockReset();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.stubEnv('SystemRoot', String.raw`C:\Windows`);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('uses Local AppData by default and preserves an explicit override', () => {
    const home = String.raw`C:\Users\test`;
    const LOCALAPPDATA = String.raw`C:\Users\test\AppData\Local`;

    expect(runtimeDirectory('win32', { LOCALAPPDATA }, home)).toBe(directory);
    expect(runtimeDirectory('win32', {}, home)).toBe(directory);
    expect(runtimeDirectory('win32', { LOCALAPPDATA, NIVE_RUNTIME_DIR: file }, home)).toBe(file);
    expect(runtimeDirectory('linux', {}, '/home/test')).toBe('/home/test/.nive-runtime');
  });

  it('runs a fixed script and passes paths through stdin', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    reply('private\r\n');
    reply('private\r\n');

    await expect(requirePrivateDirectory(directory)).resolves.toBeUndefined();

    await expect(isPrivateFile(file, fileInfo)).resolves.toBe(true);

    expect(execFile).toHaveBeenCalledTimes(2);
    const [executable, args, options] = execFile.mock.calls[0];

    expect(executable).toBe(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
    expect(args).toContain('-NonInteractive');
    expect(args.at(-1)).toBe(execFile.mock.calls[1][1].at(-1));
    expect(options).toMatchObject({ windowsHide: true, maxBuffer: 4096 });
    expect(timeout.mock.calls).toEqual([[20_000], [20_000]]);
    expect(stdin.end.mock.calls).toEqual([
      [JSON.stringify({ path: directory, directory: true, create: true }), 'utf8'],
      [JSON.stringify({ path: file, directory: false, create: false }), 'utf8'],
    ]);
  });

  it.each(['PSModulePath', 'psmodulepath', 'PsMoDuLePaTh'])('omits %s from the spawned environment', async (name) => {
    const modulePath = String.raw`C:\Program Files\PowerShell\7\Modules`;

    vi.stubEnv(name, modulePath);
    reply('private');

    await requirePrivateDirectory(directory);

    const { env } = execFile.mock.calls[0][2];

    expect(Object.keys(env).map((key) => key.toLowerCase())).not.toContain('psmodulepath');
    expect(process.env[name]).toBe(modulePath);
  });

  it('refuses relative paths and missing, invalid or failed ACL verification', async () => {
    await expect(requirePrivateDirectory('runtime')).rejects.toThrow('private_directory_required');

    expect(execFile).not.toHaveBeenCalled();

    reply('');

    await expect(requirePrivateDirectory(directory)).rejects.toThrow('private_directory_required');

    reply('private', Object.assign(new Error('PowerShell failed'), { code: 1 }));

    await expect(isPrivateFile(file, fileInfo)).resolves.toBe(false);

    reply('private', Object.assign(new Error('PowerShell failed'), { code: 1 }));

    await expect(openNewPrivateFile(file)).rejects.toThrow('private_file_required');

    reply('exists');

    await expect(openNewPrivateFile(file)).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it.each([
    { outcome: 'denied', code: 2 },
    { outcome: 'outside_local_app_data', code: 3 },
    { outcome: 'start_failed', code: 'ENOENT', started: false },
    { outcome: 'output_limit', code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
    { outcome: 'input_failed', inputFailed: true },
    { outcome: 'failed', code: 1 },
    { outcome: 'unexpected_output', stdout: 'raw output' },
  ])(
    'refuses $outcome without retrying and emits only the outcome and elapsed time',
    async ({ outcome, code, started, inputFailed, stdout }) => {
      vi.stubEnv('WINDOWS_PATH_DIAGNOSTICS', '1');
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

      reply(stdout ?? 'private', code === undefined ? null : Object.assign(new Error('raw failure'), { code }), {
        started,
        inputFailed,
      });

      await expect(requirePrivateDirectory(directory)).rejects.toThrow('private_directory_required');

      expect(execFile).toHaveBeenCalledTimes(1);
      expect(stderr.mock.calls).toEqual([
        [expect.stringMatching(new RegExp(`^Windows private path directory ${outcome} \\d+ms\\n$`))],
      ]);
    },
  );

  it('retries the directory check only after a timed-out child has closed', async () => {
    const deadline = new AbortController();

    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    const close = pendingAbort();

    reply('private');

    const checking = requirePrivateDirectory(directory);

    deadline.abort();

    await Promise.resolve();

    expect(execFile).toHaveBeenCalledTimes(1);

    close();

    await expect(checking).resolves.toBeUndefined();

    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('refuses after two directory timeouts', async () => {
    const first = new AbortController();
    const second = new AbortController();

    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(first.signal).mockReturnValueOnce(second.signal);
    const closeFirst = pendingAbort();
    const closeSecond = pendingAbort();

    const checking = requirePrivateDirectory(directory);

    first.abort();
    closeFirst();

    await vi.waitFor(() => expect(execFile).toHaveBeenCalledTimes(2));

    second.abort();
    closeSecond();

    await expect(checking).rejects.toThrow('private_path_timeout');

    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('does not retry CreateNew when PowerShell might already have created the file', async () => {
    const deadline = new AbortController();

    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    const close = pendingAbort();

    const creating = openNewPrivateFile(file);

    deadline.abort();
    close();

    await expect(creating).rejects.toThrow('private_path_timeout');

    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('keeps the PowerShell default at ten seconds and distinguishes caller aborts', async () => {
    const caller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const close = pendingAbort();

    const running = runWindowsPowerShell('script', 'value', { signal: caller.signal });

    caller.abort(new Error('raw abort reason'));
    close();

    await expect(running).resolves.toEqual({ status: 'aborted' });

    await expect(runWindowsPowerShell('script', 'value', { signal: caller.signal })).resolves.toEqual({
      status: 'aborted',
    });

    expect(timeout.mock.calls).toEqual([[10_000]]);
    expect(execFile).toHaveBeenCalledTimes(1);
  });
});
