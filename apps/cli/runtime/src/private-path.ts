import { type Stats } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, win32 } from 'node:path';

import { runWindowsPowerShell } from './windows-powershell';

// Windows PowerShell ships with .NET Framework's atomic ACL-aware creation APIs.
export const windowsPathAccess = String.raw`
[Console]::InputEncoding = [Text.Encoding]::UTF8
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$root = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
$path = [IO.Path]::GetFullPath($request.path).TrimEnd([char]'\')
if (!$root -or !$path.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { exit 1 }

$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$system = 'S-1-5-18'
$section = [Security.AccessControl.AccessControlSections]'Access,Owner'
$privateAcl = 'O:{0}D:P(A;;FA;;;{0})(A;;FA;;;{1})' -f $user, $system

function Assert-PrivatePath($path, $directory) {
  $item = if ($directory) { [IO.DirectoryInfo]::new($path) } else { [IO.FileInfo]::new($path) }
  if (!$item.Exists) { exit 1 }

  $attributes = $item.Attributes
  if (([bool]($attributes -band [IO.FileAttributes]::Directory) -ne $directory) -or
      ($attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 1 }

  $acl = if ($directory) {
    [IO.Directory]::GetAccessControl($path, $section)
  } else {
    [IO.File]::GetAccessControl($path, $section)
  }
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($descriptor.Owner.Value -ne $user -or !$acl.AreAccessRulesProtected -or $null -eq $descriptor.DiscretionaryAcl) { exit 1 }
  $ownerAllowed = $false
  foreach ($ace in $descriptor.DiscretionaryAcl) {
    if ($ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -or
        $ace.SecurityIdentifier.Value -notin @($user, $system)) { exit 1 }
    if ($ace.SecurityIdentifier.Value -eq $user -and
        !$ace.AceFlags.HasFlag([Security.AccessControl.AceFlags]::InheritOnly)) { $ownerAllowed = $true }
  }
  if (!$ownerAllowed) { exit 1 }
}

$current = $root
$parts = $path.Substring($root.Length + 1).Split('\')
for ($index = 0; $index -lt $parts.Length; $index++) {
  if ($parts[$index] -match '[<>:"|?*]|[. ]$' -or !$parts[$index]) { exit 1 }
  $current = [IO.Path]::Combine($current, $parts[$index])
  $directory = $index -lt ($parts.Length - 1) -or $request.directory
  if ($directory -and $request.directory -and $request.create -and ![IO.Directory]::Exists($current)) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetSecurityDescriptorSddlForm($privateAcl, $section)
    [void][IO.Directory]::CreateDirectory($current, $acl)
  }
  if (!$directory -and $request.create) {
    $acl = [Security.AccessControl.FileSecurity]::new()
    $acl.SetSecurityDescriptorSddlForm($privateAcl, $section)
    try {
      $file = [IO.FileStream]::new($current, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::FullControl,
        [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $acl)
      $file.Dispose()
    } catch {
      if (($_.Exception.GetBaseException().HResult -band 0xffff) -in @(80, 183)) {
        [Console]::WriteLine('exists')
        exit 0
      }
      throw
    }
  }
  Assert-PrivatePath $current $directory
}
[Console]::WriteLine('private')
`;

function windowsAccess(path: string, directory: boolean, create: boolean) {
  return runWindowsPowerShell(windowsPathAccess, JSON.stringify({ path, directory, create }));
}

export function runtimeDirectory(platform = process.platform, env = process.env, home = homedir()): string {
  if (env['NIVE_RUNTIME_DIR'] !== undefined) {
    return env['NIVE_RUNTIME_DIR'];
  }

  if (platform === 'win32') {
    return win32.join(env['LOCALAPPDATA'] ?? win32.join(home, 'AppData', 'Local'), 'Nive', 'runtime');
  }

  return join(home, '.nive-runtime');
}

export function privateMode(info: Stats, mode: number): boolean {
  return info.uid === process.getuid?.() && (info.mode & 0o7777) === mode;
}

export async function requirePrivateDirectory(directory: string): Promise<void> {
  const absolute = process.platform === 'win32' ? win32.isAbsolute(directory) : isAbsolute(directory);

  if (!absolute) {
    throw new Error('private_directory_required');
  }

  if (process.platform === 'win32') {
    const result = await windowsAccess(directory, true, true);

    if (result !== 'private') {
      throw new Error('private_directory_required');
    }

    return;
  }

  await mkdir(directory, { mode: 0o700, recursive: true });

  const info = await lstat(directory);

  if (!info.isDirectory() || !privateMode(info, 0o700)) {
    throw new Error('private_directory_required');
  }
}

export async function isPrivateFile(path: string, info: Stats): Promise<boolean> {
  if (!info.isFile()) {
    return false;
  }

  if (process.platform === 'win32') {
    const result = await windowsAccess(path, false, false);

    return result === 'private';
  }

  return privateMode(info, 0o600);
}

export async function openNewPrivateFile(path: string) {
  if (process.platform !== 'win32') {
    return open(path, 'wx', 0o600);
  }

  const result = await windowsAccess(path, false, true);

  if (result === 'exists') {
    throw Object.assign(new Error('private_file_exists'), { code: 'EEXIST' });
  }

  if (result !== 'private') {
    throw new Error('private_file_required');
  }

  return open(path, 'r+');
}

export async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') {
    // Node cannot open a Windows directory for fsync. File contents are flushed before rename.
    return;
  }

  const parent = await open(directory, 'r');

  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

export async function writePrivateFile(path: string, contents: Uint8Array | string): Promise<void> {
  const file = await openNewPrivateFile(path);

  try {
    await file.writeFile(contents);

    await file.sync();
  } finally {
    await file.close();
  }
}
