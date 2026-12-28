import { inject, REALTIME_PUBLISHER, type RealtimePublisher } from '@visomi-stack/backend-shared';
import { AuthHttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';

import { changeAuthorization } from '../change-proof/reference';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { requirePrincipal } from '../shared/http';
import { Devices } from '../devices/service';
import { SessionResponses } from '../sessions/response';

import type {
  ApproveInput,
  CancelApprovalInput,
  ConsumeApprovalInput,
  DenyInput,
  GetApprovalStatusInput,
  RequestApprovalInput,
  ReviewApprovalInput,
} from './contract';

export class DevicesController {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly devices = inject(Devices);
  private readonly responses = inject(SessionResponses);
  private readonly realtime = inject<RealtimePublisher>(REALTIME_PUBLISHER, { optional: true });

  async requestApproval(request: Request, response: Response, input: RequestApprovalInput) {
    const kind = input.body.kind ?? 'browser';
    const allowed = this.approvalKind(request);

    if (allowed && allowed !== kind) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    const pending = await this.devices.request(request.sessionID, input.body.email, kind);

    response.status(201).json({
      ...pending,
      ...(this.config.runtimeOrigin && kind === 'local-agent' && { reviewOrigin: this.config.origin }),
    });
  }

  async getApprovalStatus(request: Request, response: Response, input: GetApprovalStatusInput) {
    const state = await this.devices.status(request.sessionID, input.body.requestId);

    response.json(state);
  }

  async reviewApproval(request: Request, response: Response, input: ReviewApprovalInput) {
    const state = await this.devices.review(request.sessionID, requirePrincipal(request), input.body.requestId);

    response.json(state);
  }

  async cancelApproval(request: Request, response: Response, input: CancelApprovalInput) {
    await this.devices.cancel(request.sessionID, input.body.requestId);

    response.status(204).end();
  }

  async consumeApproval(request: Request, response: Response, input: ConsumeApprovalInput) {
    const user = await this.devices.consume(
      request.sessionID,
      input.body.requestId,
      input.body.userCode,
      this.approvalKind(request),
    );

    await this.responses.send(request, response, user);

    if (user.method === 'local-agent') {
      void this.realtime?.notifyUser(user.id).catch(() => undefined);
    }
  }

  async approve(request: Request, response: Response, input: ApproveInput) {
    await this.devices.decide(
      request.sessionID,
      requirePrincipal(request),
      input.body,
      true,
      changeAuthorization(request, input.body.proof),
    );

    response.status(204).end();
  }

  async deny(request: Request, response: Response, input: DenyInput) {
    await this.devices.decide(request.sessionID, requirePrincipal(request), input.body, false);

    response.status(204).end();
  }

  private approvalKind(request: Request): 'browser' | 'local-agent' | undefined {
    if (this.config.runtimeOrigin) {
      return request.get('origin') === this.config.runtimeOrigin ? 'local-agent' : 'browser';
    }
  }
}
