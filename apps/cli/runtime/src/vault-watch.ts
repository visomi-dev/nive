import { syncBatchPushTimeoutMs, syncWatchBody } from '@visomi-stack/shared-db';
import { signSyncRequest } from '@visomi-stack/web-frontend-db';

import type { VaultHttp } from './vault-http';

export function watchVault(
  api: VaultHttp,
  signer: Parameters<typeof signSyncRequest>[0],
  epoch: number,
  {
    busy,
    trackReconciliation,
    reconcileVault,
    lockForFailure,
  }: {
    busy: () => boolean;
    trackReconciliation: (task: Promise<void>) => void;
    reconcileVault: (signal: AbortSignal, disconnected: () => boolean) => Promise<void>;
    lockForFailure: (error: unknown) => Promise<unknown>;
  },
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: NodeJS.Timeout | undefined;
  let socket: Awaited<ReturnType<VaultHttp['socket']>> | undefined;
  const schedule = (delay: number) => {
    if (signal.aborted) {
      return;
    }

    clearTimeout(timer);
    timer = setTimeout(() => {
      if (busy()) {
        schedule(1000);

        return;
      }

      trackReconciliation(reconcile());
    }, delay);
  };
  const reconcile = async () => {
    // Allow time for the batch push and the pulls that verify its outcome.
    const deadline = AbortSignal.timeout(syncBatchPushTimeoutMs + 30_000);
    const lifetime = AbortSignal.any([signal, deadline]);

    try {
      await reconcileVault(lifetime, () => !socket?.connected);
    } catch (error) {
      if (!deadline.aborted || error !== deadline.reason) {
        await lockForFailure(error);
      }
    } finally {
      schedule(socket?.connected ? 30_000 : 5_000);
    }
  };

  void signSyncRequest(signer, epoch, syncWatchBody(api.csrf), () => signal.throwIfAborted())
    .then(async (proof) => {
      if (signal.aborted) {
        return;
      }

      const connected = await api.socket('/vault', { proof });

      socket = connected;

      if (signal.aborted) {
        socket.disconnect();

        return;
      }

      socket.on('connect', () => schedule(30_000));
      socket.on('vault:changed', () => schedule(0));
      socket.on('disconnect', () => schedule(0));
      socket.on('connect_error', () => schedule(5000));
      socket.connect();
    })
    .catch(() => undefined);
  schedule(5000);

  return () => {
    controller.abort();
    clearTimeout(timer);
    socket?.disconnect();
    socket?.removeAllListeners();
  };
}
