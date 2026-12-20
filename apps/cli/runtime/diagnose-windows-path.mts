import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { win32 } from 'node:path';

import { windowsPathAccess } from './src/private-path';
import { windowsPowerShellCommand } from './src/windows-powershell';

function runDiagnostic(label: string, script: string, input: string): void {
  const command = windowsPowerShellCommand(script);

  assert.ok(command, 'SystemRoot must be an absolute path.');

  const result = spawnSync(command.executable, command.args, {
    env: command.env,
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });

  console.log(`${label} exit code: ${result.status}`);
  console.log(`stdout:\n${result.stdout ?? ''}`);
  console.log(`stderr:\n${result.stderr ?? ''}`);

  if (result.error) {
    console.error(result.error);
  }
}

if (process.platform === 'win32') {
  const localAppData = process.env['LOCALAPPDATA'];

  assert.ok(localAppData && win32.isAbsolute(localAppData), 'LOCALAPPDATA must be an absolute path.');

  const path = win32.join(localAppData, `Nive diag ${randomUUID()}`);
  const input = JSON.stringify({ path, directory: true, create: true });

  try {
    runDiagnostic('Traced private directory check', `Set-PSDebug -Trace 1\n${windowsPathAccess}`, input);
    runDiagnostic(
      'Runner groups and directory ACL',
      String.raw`
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
& (Join-Path $env:SystemRoot 'System32\whoami.exe') /groups
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
"Owner SID: $($identity.Owner.Value)"
"User SID: $($identity.User.Value)"
if (Test-Path -LiteralPath $request.path) {
  "Directory SDDL: $((Get-Acl -LiteralPath $request.path).Sddl)"
} else {
  'Directory SDDL unavailable because the diagnostic directory was not created.'
}
`,
      input,
    );
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}
