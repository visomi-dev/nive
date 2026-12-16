import { DOCUMENT, Service, inject, signal } from '@angular/core';
import type { Socket } from 'socket.io-client';

import { BrowserTelemetry } from '../../observability/browser-telemetry';
import { watchReconciliation } from '../../shared/realtime/watch-reconciliation';

type ApprovalEvent = 'connected' | 'disconnected' | 'changed';

@Service({ autoProvided: false })
export class BrowserRealtimeSession {
  private readonly document = inject(DOCUMENT);
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });

  private readonly online = signal(false);
  private readonly sessionRevision = signal(0);
  private readonly pairingRevision = signal(0);

  private session: Socket | undefined;

  readonly connected = this.online.asReadonly();
  readonly sessionChanges = this.sessionRevision.asReadonly();
  readonly vaultPairingChanges = this.pairingRevision.asReadonly();

  connectSession(refresh: () => void): () => void {
    const invalidatePairing = () => this.pairingRevision.update((revision) => revision + 1);
    const close = this.open('/session', (socket) => {
      this.session = socket;
      socket.on('connect', () => {
        this.online.set(true);
        this.telemetry?.usage('realtime_connected');

        invalidatePairing();
      });

      socket.on('disconnect', (reason) => {
        this.online.set(false);

        if (reason === 'io server disconnect') {
          refresh();
        }
      });

      socket.on('connect_error', () => this.online.set(false));
      socket.on('session:changed', () => {
        this.sessionRevision.update((revision) => revision + 1);
        refresh();
      });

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

  watchVault(
    authorize: () => Promise<unknown>,
    notify: (cursor: number) => void,
    { checkOnFirstConnection = true } = {},
  ): () => void {
    const view = this.document.defaultView;

    if (!view) {
      return () => undefined;
    }

    let connected = false;
    let failureReported = false;
    let firstConnection = true;
    let cursor: number | undefined;
    const watch = watchReconciliation(
      view,
      () => {
        const next = cursor ?? 0;

        cursor = undefined;
        notify(next);
      },
      () => connected,
    );
    const invalidate = (hint = 0) => {
      cursor = cursor === 0 || hint === 0 ? 0 : Math.max(cursor ?? 0, hint);
      watch.wake();
    };
    const connectionChanged = () => {
      const check = checkOnFirstConnection || !firstConnection;

      firstConnection = false;

      if (check) {
        invalidate();
      }
    };
    // A stalled handshake can report no error until well after the initial vault data should be readable.
    const openingFallback = checkOnFirstConnection ? view.setTimeout(watch.wake, 500) : undefined;
    const failed = () => {
      connected = false;
      view.clearTimeout(openingFallback);

      if (failureReported) {
        return;
      }

      failureReported = true;
      connectionChanged();
    };
    const close = this.open(
      '/vault',
      (socket) => {
        socket.auth = (reply) => {
          void authorize().then(
            (proof) => reply({ proof }),
            () => reply({}),
          );
        };

        socket.on('connect', () => {
          connected = true;
          failureReported = false;
          view.clearTimeout(openingFallback);
          connectionChanged();
        });

        socket.on('disconnect', (reason) => {
          failed();

          if (reason === 'io server disconnect') {
            socket.connect();
          }
        });

        socket.on('connect_error', failed);

        socket.on('vault:changed', (hint: unknown) => {
          if (
            this.document.visibilityState !== 'hidden' &&
            typeof hint === 'number' &&
            Number.isSafeInteger(hint) &&
            hint >= 0 &&
            hint <= 2_147_483_647
          ) {
            invalidate(hint);
          }
        });
      },
      failed,
    );

    return () => {
      view.clearTimeout(openingFallback);
      watch.stop();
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
