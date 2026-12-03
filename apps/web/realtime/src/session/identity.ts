import type { Session } from 'express-session';
import type { Socket } from 'socket.io';

type SocketSession = Session & { passport?: { user?: unknown }; csrf?: string };

export async function reloadSocketSession(socket: Pick<Socket, 'request'>) {
  const request = socket.request as Socket['request'] & { session?: SocketSession; sessionID?: string };
  const session = request.session;

  if (!session || !request.sessionID) {
    return null;
  }

  await new Promise<void>((resolve, reject) => session.reload((error: unknown) => (error ? reject(error) : resolve())));

  // Reload replaces the session attached to the request.
  const reloaded = request.session;

  return reloaded ? { id: request.sessionID, user: reloaded.passport?.user, csrf: reloaded.csrf } : null;
}
