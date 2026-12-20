import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';

import type { IpcIdentity } from './ipc-identity';
import { windowsPowerShellCommand } from './windows-powershell';

// Node's pipe client leaves Windows' default impersonation level in place. The
// managed client opens the same handle used by the handshake with anonymous SQOS.
const pipeClient = `
$stdin = [Console]::OpenStandardInput()
$stdout = [Console]::OpenStandardOutput()
$nameBytes = [byte[]]::new(32)
$offset = 0
while ($offset -lt $nameBytes.Length) {
  $count = $stdin.Read($nameBytes, $offset, $nameBytes.Length - $offset)
  if (!$count) { exit 1 }
  $offset += $count
}
$name = [Text.Encoding]::ASCII.GetString($nameBytes)
if ($name -cnotmatch '^[0-9a-f]{32}$') { exit 1 }

$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', ('nive-' + $name), [IO.Pipes.PipeDirection]::InOut,
  [IO.Pipes.PipeOptions]::Asynchronous, [Security.Principal.TokenImpersonationLevel]::Anonymous)
try {
  try {
    $pipe.Connect(300)
  } catch [TimeoutException] {
    exit 2
  }
  $stdout.WriteByte(1)
  $stdout.Flush()
  $upload = $stdin.CopyToAsync($pipe)
  $download = $pipe.CopyToAsync($stdout)
  [void][Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($upload, $download))
} finally {
  $pipe.Dispose()
}
`;

export function openWindowsPipe(
  identity: IpcIdentity,
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<Duplex | undefined> {
  const command = windowsPowerShellCommand(pipeClient);

  if (!command || signal.aborted || deadline.aborted) {
    return Promise.reject(new Error('agent_unavailable'));
  }

  const child = spawn(command.executable, command.args, {
    env: command.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });

  return new Promise((resolve, reject) => {
    const abort = () => {
      child.kill();
      fail();
    };
    const cleanup = () => {
      deadline.removeEventListener('abort', abort);
      child.stdout.off('readable', ready);
    };
    const fail = () => {
      cleanup();
      reject(new Error('agent_unavailable'));
    };
    const ready = () => {
      const marker: Buffer | null = child.stdout.read(1);

      if (!marker) {
        return;
      }

      if (marker[0] !== 1) {
        abort();

        return;
      }

      cleanup();

      const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });

      stream.on('error', () => undefined);
      stream.once('close', () => child.kill());
      resolve(stream);
    };

    child.on('error', fail);
    child.stdin.on('error', () => undefined);
    child.once('close', (code) => {
      cleanup();

      signal.removeEventListener('abort', abort);

      if (code === 2) {
        resolve(undefined);
      } else {
        fail();
      }
    });
    child.stdout.on('readable', ready);
    deadline.addEventListener('abort', abort, { once: true });
    signal.addEventListener('abort', abort, { once: true });
    child.stdin.write(identity.name, 'ascii');
  });
}
