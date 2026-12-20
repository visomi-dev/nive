import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function spawnRuntime(entry: 'agent.mjs' | 'telemetry-sender.mjs', args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [fileURLToPath(new URL(entry, import.meta.url)), ...args], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
  });

  child.on('error', () => undefined);
  child.unref();
}
