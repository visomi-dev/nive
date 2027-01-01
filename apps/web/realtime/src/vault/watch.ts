import type { VaultWatchTarget } from '@visomi-stack/backend-shared';
import type { Server, Socket } from 'socket.io';

import { observeRealtime } from '../observability';
import { reloadSocketSession } from '../session/identity';

export type VaultWatch = (
  session: { id: string; user: unknown; csrf?: string },
  proof: unknown,
  protocol?: unknown,
) => Promise<VaultWatchTarget>;

export function attachVaultWatch(io: Server, verify: VaultWatch) {
  const vault = io.of('/vault');

  async function authorize(socket: Socket): Promise<VaultWatchTarget | undefined> {
    const session = await reloadSocketSession(socket);

    if (session) {
      return verify(session, socket.handshake.auth['proof'], socket.handshake.auth['protocol']);
    }

    return undefined;
  }

  vault.use((socket, next) => {
    void observeRealtime('realtime.vault.subscribe', () => authorize(socket), Boolean).then(
      (target) => {
        if (!target) {
          next(new Error('subscription_unavailable'));

          return;
        }

        socket.data.vaultTarget = target;
        next();
      },
      (error: unknown) => {
        const needsDevice = error instanceof Error && 'code' in error && error.code === 'device_approval_required';

        next(new Error(needsDevice ? 'device_approval_required' : 'subscription_unavailable'));
      },
    );
  });

  vault.on('connection', (socket) => {
    const { scopeId, keyScopeId, domain }: VaultWatchTarget = socket.data.vaultTarget;

    void socket.join([streamRoom(scopeId, domain), membershipRoom(keyScopeId, domain)]);
  });

  return (scopeId: string, domain: string, cursor: number) =>
    observeRealtime('realtime.vault.notify', async () => {
      const sockets = new Set(vault.adapter.rooms.get(streamRoom(scopeId, domain)));

      if (cursor === 0) {
        for (const id of vault.adapter.rooms.get(membershipRoom(scopeId, domain)) ?? []) {
          sockets.add(id);
        }
      }

      await Promise.all(
        [...sockets].map(async (id) => {
          const socket = vault.sockets.get(id);

          if (!socket) {
            return;
          }

          try {
            const current = await authorize(socket);
            const sameStream = current?.scopeId === scopeId;
            const sameMembership = cursor === 0 && current?.keyScopeId === scopeId;

            if (current?.domain === domain && (sameStream || sameMembership) && socket.connected) {
              socket.emit('vault:changed', cursor);

              return;
            }
          } catch {
            // Current scope and device authority is required for every delivery.
          }

          socket.disconnect(false);
        }),
      );
    });
}

function streamRoom(scopeId: string, domain: string): string {
  return `stream:${domain}:${scopeId}`;
}

function membershipRoom(scopeId: string, domain: string): string {
  return `membership:${domain}:${scopeId}`;
}
