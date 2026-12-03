import { Service, signal } from '@angular/core';
import type { Socket } from 'socket.io-client';

type ApprovalEvent = 'connected' | 'disconnected' | 'changed';

@Service({ autoProvided: false })
export class BrowserRealtimeSession {
  private readonly online = signal(false);
  private readonly cloudRevision = signal(0);
  private readonly pairingRevision = signal(0);

  private session: Socket | undefined;

  readonly connected = this.online.asReadonly();
  readonly cloudChanges = this.cloudRevision.asReadonly();
  readonly vaultPairingChanges = this.pairingRevision.asReadonly();

  connectSession(refresh: () => void): () => void {
    const invalidateCloud = () => this.cloudRevision.update((revision) => revision + 1);
    const invalidatePairing = () => this.pairingRevision.update((revision) => revision + 1);
    const close = this.open('/session', (socket) => {
      this.session = socket;
      socket.on('connect', () => {
        this.online.set(true);

        invalidateCloud();
        invalidatePairing();
      });

      socket.on('disconnect', (reason) => {
        this.online.set(false);

        if (reason === 'io server disconnect') {
          refresh();
        }
      });

      socket.on('connect_error', () => this.online.set(false));
      socket.on('session:changed', refresh);
      socket.on('cloud:changed', invalidateCloud);
      socket.on('vault-pairing:changed', invalidatePairing);
    });

    return () => {
      close();
      this.session = undefined;
      this.online.set(false);
    };
  }

  async checkSession(): Promise<boolean> {
    const socket = this.session;

    if (!socket?.connected) {
      return false;
    }

    try {
      const current: unknown = await socket.timeout(3000).emitWithAck('session:check');

      return this.session === socket && socket.connected && current === true;
    } catch {
      return false;
    }
  }

  watchDeviceApproval(requestId: string, notify: (event: ApprovalEvent) => void): () => void {
    return this.open(
      '/',
      (socket) => {
        socket.auth = { requestId };
        socket.on('connect', () => notify('connected'));
        socket.on('disconnect', () => notify('disconnected'));
        socket.on('connect_error', () => notify('disconnected'));
        socket.on('device-approval:changed', () => notify('changed'));
      },
      () => notify('disconnected'),
    );
  }

  watchVault(authorize: () => Promise<unknown>, notify: (cursor: number) => void): () => void {
    let refreshRequested = false;
    const refresh = () => {
      if (refreshRequested) {
        return;
      }

      refreshRequested = true;
      notify(0);
    };
    // Reconcile even when a socket cannot join, without racing every successful first join with an HTTP pull.
    const fallback = setTimeout(refresh, 500);
    const close = this.open('/vault', (socket) => {
      socket.auth = (reply) => {
        void authorize().then(
          (proof) => reply({ proof }),
          () => reply({}),
        );
      };

      socket.on('connect', () => {
        clearTimeout(fallback);
        refreshRequested = false;
        notify(0);
      });

      socket.on('disconnect', (reason) => {
        if (!(reason === 'io server disconnect')) {
          return;
        }

        refresh();
        socket.connect();
      });

      socket.on('connect_error', (error) => {
        if (error.message === 'subscription_unavailable') {
          refresh();
        }
      });

      socket.on('vault:changed', (cursor: unknown) => {
        if (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor > 0 && cursor <= 2_147_483_647) {
          notify(cursor);
        }
      });
    });

    return () => {
      clearTimeout(fallback);
      close();
    };
  }

  private open(namespace: string, configure: (socket: Socket) => void, failed?: () => void): () => void {
    let stopped = false;
    let socket: Socket | undefined;

    void import('socket.io-client')
      .then(({ io }) => {
        if (stopped) {
          return;
        }

        socket = io(namespace, {
          autoConnect: false,
          forceNew: true,
          path: '/socket.io',
          transports: ['websocket'],
        });

        configure(socket);

        socket.connect();
      })
      .catch(() => {
        if (!stopped) {
          failed?.();
        }
      });

    return () => {
      stopped = true;
      socket?.removeAllListeners();
      socket?.disconnect();
    };
  }
}
