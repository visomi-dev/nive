// Run only in CI after a failed Windows smoke test, using a disposable synthetic directory.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { win32 } from 'node:path';

import { windowsPathAccess } from './src/private-path';
import { windowsPowerShellCommand } from './src/windows-powershell';

function runDiagnostic(label: string, script: string, input: string): void {
  const command = windowsPowerShellCommand(script);

  if (!command) {
    throw new Error('SystemRoot must be an absolute path.');
  }

  const result = spawnSync(command.executable, command.args, {
    env: command.env,
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });

  console.log(`${label} exit code: ${result.status ?? 'unavailable'}`);
  console.log(`stdout:\n${result.stdout ?? ''}`);
  console.log(`stderr:\n${result.stderr ?? ''}`);

  if (result.error) {
    console.log(`${label} could not complete.`);
  }
}

async function diagnoseWindowsPath(): Promise<void> {
  const localAppData = process.env['LOCALAPPDATA'];

  if (!localAppData || !win32.isAbsolute(localAppData)) {
    console.error('LOCALAPPDATA must be an absolute path.');
    process.exitCode = 1;

    return;
  }

  const path = win32.join(localAppData, `Nive diag ${randomUUID()}`);
  const input = JSON.stringify({ path, directory: true, create: true });

  try {
    runDiagnostic('Traced private directory check', `Set-PSDebug -Trace 1\n${windowsPathAccess}`, input);
    runDiagnostic(
      'Runner identity and directory ACL checks',
      String.raw`
[Console]::InputEncoding = [Text.Encoding]::UTF8
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
"Token owner matches runner user: $($identity.Owner -eq $identity.User)"
if (!(Test-Path -LiteralPath $request.path -PathType Container)) {
  'Diagnostic directory was not created.'
  exit 0
}
$acl = Get-Acl -LiteralPath $request.path
$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
"Directory owner matches runner user: $($owner -eq $identity.User)"
"Directory ACL inheritance disabled: $($acl.AreAccessRulesProtected)"
`,
      input,
    );
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

if (process.platform === 'win32') {
  try {
    await diagnoseWindowsPath();
  } catch {
    console.error('Windows runtime directory diagnostic could not complete.');
    process.exitCode = 1;
  }
}
