import { routes } from '@visomi-stack/web-backend-shared';
import { Router, type Request } from 'express';

import type { AuthConfig } from '../shared/config';
import { resolveMailLocale } from '../shared/http';
import { requireVaultOrigin } from '../shared/security';

import { changeProofContracts as contracts, changeProofOptionsDto } from './contract';
import { changeOrigin } from './reference';
import type { ChangeProof } from './service';

function browser(request: Request) {
  return {
    sid: request.sessionID,
    origin: changeOrigin(request),
    current: request.user,
  };
}

export function createChangeProofRouter(proof: ChangeProof, config: AuthConfig) {
  const router = Router();

  routes.register(router, [
    {
      contract: contracts.methods,
      handler: async (request, response, { body }) => {
        const result = await proof.methods(browser(request), body.intent);

        response.json(result);
      },
    },
    {
      contract: contracts.start,
      handler: async (request, response, { body }) => {
        const result = await proof.start(browser(request), body, resolveMailLocale(request));

        response.json(result);
      },
    },
    {
      contract: contracts.verify,
      handler: async (request, response, { body }) => {
        const result = await proof.verify(browser(request), body);

        response.json(result);
      },
    },
    {
      contract: contracts.cancel,
      handler: async (request, response, { body }) => {
        await proof.cancel(browser(request), body);

        response.json({ cancelled: true });
      },
    },
    {
      contract: contracts.launch,
      handler: async (request, response, { body }) => {
        requireVaultOrigin(request, config);
        const result = await proof.launch(request.sessionID, body);

        response.json(result);
      },
    },
    {
      contract: contracts.options,
      handler: async (request, response, { body }) => {
        requireVaultOrigin(request, config);
        const result = await proof.options(request.sessionID, body);

        response.json(changeProofOptionsDto.parse(result));
      },
    },
    {
      contract: contracts.assertion,
      handler: async (request, response, { body }) => {
        requireVaultOrigin(request, config);
        const result = await proof.assertion(request.sessionID, body);

        response.json(result);
      },
    },
  ]);

  return router;
}
