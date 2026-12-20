import { type Stats } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isPrivateFile, openNewPrivateFile, requirePrivateDirectory, runtimeDirectory } from './private-path';

const { execFile, stdin } = vi.hoisted(() => ({
  execFile: vi.fn(),
  stdin: { on: vi.fn(), end: vi.fn() },
}));

vi.mock('node:child_process', () => ({ execFile }));

function reply(stdout: string, error: Error | null = null) {
  execFile.mockImplementation((_file, _args, _options, callback: (error: Error | null, stdout: string) => void) => {
    callback(error, stdout);

    return { stdin };
  });
}

describe('Windows private paths', () => {
  const platform = process.platform;
  const directory = String.raw`C:\Users\test\AppData\Local\Nive\runtime`;
  const file = directory + String.raw`\account-session.json`;
  const fileInfo = { isFile: () => true } as Stats;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.stubEnv('SystemRoot', String.raw`C:\Windows`);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    vi.unstubAllEnvs();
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
    reply('private\r\n');

    await expect(requirePrivateDirectory(directory)).resolves.toBeUndefined();

    await expect(isPrivateFile(file, fileInfo)).resolves.toBe(true);

    expect(execFile).toHaveBeenCalledTimes(2);
    const [executable, args, options] = execFile.mock.calls[0];

    expect(executable).toBe(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
    expect(args).toContain('-NonInteractive');
    expect(args.at(-1)).toBe(execFile.mock.calls[1][1].at(-1));
    expect(options).toMatchObject({ windowsHide: true, timeout: 10_000 });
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

    await expect(isPrivateFile(file, fileInfo)).resolves.toBe(false);

    reply('private', new Error('PowerShell failed'));

    await expect(isPrivateFile(file, fileInfo)).resolves.toBe(false);

    await expect(openNewPrivateFile(file)).rejects.toThrow('private_file_required');

    reply('exists');

    await expect(openNewPrivateFile(file)).rejects.toMatchObject({ code: 'EEXIST' });
  });
});
