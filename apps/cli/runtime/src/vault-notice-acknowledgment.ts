import { connectAgent, frames, sendMessage } from './ipc-transport';
import { vaultStatusReply } from './vault-protocol';

const connectTimeoutMs = 10_000;
const replyTimeoutMs = 1_000;

export async function acknowledgeBatchNotices(
  directory: string,
  ids: readonly string[],
  lifetime: AbortSignal,
  household?: { scopeId?: string },
) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([lifetime, deadline.signal]);

  signal.throwIfAborted();

  const abort = () => deadline.abort();
  let timeout = setTimeout(abort, connectTimeoutMs);
  let onAbort!: () => void;
  // IPC identity lookup can still be pending after the connection signal aborts.
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const acknowledge = async () => {
    const socket = await connectAgent(directory, signal, deadline.signal);

    if (!socket) {
      throw new Error('unavailable');
    }

    try {
      signal.throwIfAborted();
      clearTimeout(timeout);
      timeout = setTimeout(abort, replyTimeoutMs);

      const command = { kind: 'acknowledge-batch-notices', ids };

      await sendMessage(socket, household ? { kind: 'household', scopeId: household.scopeId, command } : command);

      for await (const frame of frames(socket)) {
        if (vaultStatusReply.parse(frame).status === 'acknowledged') {
          return;
        }

        break;
      }

      throw new Error('unavailable');
    } finally {
      socket.destroy();
    }
  };

  try {
    await Promise.race([acknowledge(), cancelled]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', onAbort);
  }
}
