import { randomBytes } from 'node:crypto';

import { inject } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';

import { SessionResponses } from '../sessions/response';
import { Sessions } from '../sessions/service';
import { AUTH_CONFIG, cookieScope, surfaceOrigin, type AuthConfig } from '../shared/config';
import { requirePrincipal, saveSession, sessionView } from '../shared/http';

import type { CloseSessionInput } from './contract';

export class SessionsController {
  private readonly sessions = inject(Sessions);
  private readonly responses = inject(SessionResponses);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);

  async listSessions(request: Request, response: Response) {
    const sessions = await this.sessions.listSessions(request.sessionID, requirePrincipal(request));

    response.json({ sessions });
  }

  async agentStatus(request: Request, response: Response) {
    const sessions = await this.sessions.listSessions(request.sessionID, requirePrincipal(request));

    response.json({ signedIn: sessions.some(({ method }) => method === 'local-agent') });
  }

  async closeSession(request: Request, response: Response, input: CloseSessionInput) {
    const self = await this.sessions.closeSessions(request.sessionID, requirePrincipal(request), input.params.id);

    if (self) {
      const { name } = cookieScope(this.config, surfaceOrigin(this.config, request.get('host')));

      response.clearCookie(name, { path: '/', secure: this.config.secure, sameSite: 'lax', httpOnly: true });
    }

    response.status(204).end();
  }

  async revokeOtherSessions(request: Request, response: Response) {
    await this.sessions.closeSessions(request.sessionID, requirePrincipal(request));

    response.status(204).end();
  }

  async getSession(request: Request, response: Response) {
    request.session.csrf ??= randomBytes(32).toString('base64url');

    await saveSession(request);

    response.json(sessionView(request));
  }

  async logout(request: Request, response: Response) {
    await this.responses.send(request, response, null);
  }
}
