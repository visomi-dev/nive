import { setTimeout as delay } from 'node:timers/promises';

import { readIpcIdentity } from './ipc-identity';
import { spawnRuntime } from './runtime-process';
import { agentAvailable, callVault } from './vault-socket';

function agentStarting(error: unknown) {
  if (error instanceof Error && error.message === 'agent_unavailable') {
    return false;
  }

  throw error;
}

export async function startAgent(directory: string, origin: string, signal: AbortSignal) {
  const running = await agentAvailable(directory).catch(agentStarting);

  if (running) {
    return;
  }

  spawnRuntime('agent.mjs', [], { ...process.env, NIVE_RUNTIME_DIR: directory, NIVE_WEB_ORIGIN: origin });

  const deadline = performance.now() + 15_000;

  while (performance.now() < deadline) {
    await delay(50, undefined, { signal });

    const ready = await agentAvailable(directory).catch(agentStarting);

    if (ready) {
      return;
    }
  }

  throw new Error('agent_unavailable');
}

export async function retireAgent(directory: string, origin: string, signal: AbortSignal): Promise<void> {
  const identity = await readIpcIdentity(directory);

  if (!identity) {
    return;
  }

  identity.secret.fill(0);

  await startAgent(directory, origin, signal);

  await callVault(directory, { kind: 'rotate-ipc' }, signal);
}
