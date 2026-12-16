import type { Server, Socket } from 'socket.io';

import { observeRealtime } from '../observability';

import { reloadSocketSession } from './identity';

export type ReadSessionUser = (serialized: unknown) => Promise<string | null>;

export function attachSessionChannel(io: Server, readUser: ReadSessionUser) {
  const sessions = io.of('/session');

  async function identify(socket: Socket) {
    const session = await reloadSocketSession(socket);

    if (!session) {
      return null;
    }

    const userId = await readUser(session.user);

    return userId ? { sessionId: session.id, userId } : null;
  }

  async function isCurrent(socket: Socket): Promise<boolean> {
    const identity = await identify(socket);

    return Boolean(identity && identity.sessionId === socket.data.sessionId && identity.userId === socket.data.userId);
  }

  sessions.use((socket, next) => {
    void observeRealtime('realtime.session.subscribe', () => identify(socket), Boolean).then(
      (identity) => {
        if (!identity) {
          next(new Error('session_unavailable'));

          return;
        }

        Object.assign(socket.data, identity);
        next();
      },
      () => next(new Error('session_unavailable')),
    );
  });

  sessions.on('connection', (socket) => {
    void socket.join([`session:${socket.data.sessionId}`, `user:${socket.data.userId}`]);
    let checking = false;

    socket.on('session:check', (ack: unknown) => {
      if (checking || typeof ack !== 'function') {
        return;
      }

      checking = true;
      void observeRealtime('realtime.session.check', () => isCurrent(socket), Boolean)
        .catch(() => false)
        .then((current) => {
          checking = false;

          if (!socket.connected) {
            return;
          }

          ack(current);

          if (!current) {
            socket.disconnect();
          }
        });
    });
  });

  async function notify(
    room: string,
    event: 'session:changed' | 'vault-pairing:changed' = 'session:changed',
  ): Promise<void> {
    await Promise.all(
      [...(sessions.adapter.rooms.get(room) ?? [])].map(async (id) => {
        const socket = sessions.sockets.get(id);

        if (!socket) {
          return;
        }

        const current = await isCurrent(socket).catch(() => false);

        if (socket.connected) {
          if (current) {
            socket.emit(event);
          } else {
            socket.disconnect();
          }
        }
      }),
    );
  }

  return {
    notifySession: (sessionId: string) =>
      observeRealtime('realtime.session.notify', () => notify(`session:${sessionId}`)),
    notifyUser: (userId: string) => observeRealtime('realtime.session.notify', () => notify(`user:${userId}`)),
    notifyVaultPairing: (userId: string) =>
      observeRealtime('realtime.vault.pairing.notify', () => notify(`user:${userId}`, 'vault-pairing:changed')),
  };
}
