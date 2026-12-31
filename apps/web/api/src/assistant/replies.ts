import { maxChangeRounds, readJobReview, replyToJob } from '@nive/backend-assistant';
import { assistantSchema } from '@visomi-stack/backend-db';
import { defineRoute, HttpError, routes } from '@visomi-stack/web-backend-shared';
import { json, Router, type ErrorRequestHandler } from 'express';
import { z } from 'zod';

import type { AuthRuntime } from '../auth/runtime';
import {
  commonErrors,
  cookieSecurity,
  csrfSecurity,
  identifierSchema,
  identityParams,
  mutationDescription,
} from '../auth/shared/contracts';
import { lockIdentity, requireFull } from '../auth/shared/identity';
import { persistenceGuards } from '../db/router';

export const assistantJobsPath = '/assistant/jobs';
const round = z.int().min(0).max(maxChangeRounds);
const read = defineRoute({
  method: 'get',
  path: '/:id',
  tags: ['assistant'],
  operationId: 'assistant_readJobReview',
  summary: 'Read the current assistant job review state',
  security: cookieSecurity,
  request: z.object({ params: identityParams, query: z.strictObject({}) }),
  responses: {
    ...commonErrors,
    200: {
      description: 'Job review metadata.',
      content: {
        'application/json': {
          schema: z.object({
            state: z.enum(assistantSchema.jobStates),
            round,
            expiresAt: z.iso.datetime(),
            code: z.enum(assistantSchema.changeRoundCodes).nullable(),
          }),
        },
      },
    },
  },
});
const reply = defineRoute({
  method: 'post',
  path: '/:id/reply',
  tags: ['assistant'],
  operationId: 'assistant_replyToJob',
  summary: 'Confirm, discard or request a change to an assistant result',
  security: csrfSecurity,
  description: mutationDescription,
  request: z.object({
    params: identityParams,
    query: z.strictObject({}),
    body: z.strictObject({
      round,
      operationId: identifierSchema,
      action: z.enum(['confirm', 'discard', 'request_change']),
    }),
  }),
  responses: {
    ...commonErrors,
    204: { description: 'Reply accepted or already applied.' },
    409: { ...commonErrors[409], description: 'The job cannot accept this reply at the supplied round.' },
    413: { ...commonErrors[413], description: 'JSON body exceeds 1 KiB.' },
  },
});

export const assistantApiContracts = [read, reply].map((contract) => ({
  ...contract,
  path: `${assistantJobsPath}${contract.path}`,
}));

const errors: ErrorRequestHandler = (error, _request, _response, next) => {
  const type = (error as { type?: string })?.type;

  if (type === 'entity.too.large') {
    return next(new HttpError(413, 'request_invalid'));
  }

  if (type === 'entity.parse.failed' || type === 'encoding.unsupported') {
    return next(new HttpError(400, 'request_invalid'));
  }

  return next(HttpError.is(error) ? error : new HttpError(503, 'assistant_unavailable'));
};

export function createAssistantRepliesRouter(auth: AuthRuntime) {
  const router = Router();

  router.use(...persistenceGuards(auth, 'assistant'));
  routes.register(router, [
    {
      contract: read,
      handler: async (request, response, { params }) => {
        const review = await readJobReview(auth.database, requireFull(request.user).id, params.id);

        if (!review) {
          throw new HttpError(404, 'not_found');
        }

        return response.json(review);
      },
    },
    {
      contract: reply,
      beforeValidation: [json({ limit: '1kb', inflate: false })],
      handler: async (request, response, { params, body }) => {
        const principal = requireFull(request.user);
        const result = await auth.database.transaction(async (tx) => {
          const user = await lockIdentity(tx, request.sessionID, principal);

          if (!user.emailVerifiedAt) {
            throw new HttpError(403, 'account_verification_required');
          }

          return replyToJob(tx, user.id, params.id, body);
        });

        if (result === 'not_found') {
          throw new HttpError(404, 'not_found');
        }

        if (result === 'conflict') {
          throw new HttpError(409, 'assistant_reply_conflict');
        }

        return response.status(204).end();
      },
    },
  ]);
  router.use(errors);

  return router;
}
