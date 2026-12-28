import { createApiDocument, defineRoute, type RouteContract } from '@visomi-stack/web-backend-shared';
import { z } from 'zod';

import { changeProofContracts } from './auth/change-proof/contract';
import { devicesContracts } from './auth/devices/contract';
import { emailContracts } from './auth/email/contract';
import { googleAccountContracts, googleContracts } from './auth/google/contract';
import { methodsContracts } from './auth/methods/contract';
import {
  combinedPasskeyContracts,
  firstPasskeyContracts,
  passkeysContracts,
  replacementContracts,
} from './auth/passkeys/contract';
import { passkeyRecoveryContracts } from './auth/passkeys/recovery-contract';
import { passwordContracts } from './auth/password/contract';
import { recoveryContracts } from './auth/recovery/contract';
import { sessionsContracts } from './auth/sessions/contract';
import { totpContracts } from './auth/totp/contract';
import { observabilityContracts } from './observability/router';
import { runtimeTelemetryContract } from './observability/runtime-intake';

export const homeContract = defineRoute({
  method: 'get',
  path: '/',
  operationId: 'api_home',
  summary: 'API availability',
  tags: ['api'],
  security: [],
  request: z.object({}),
  responses: {
    200: {
      description: 'API is available.',
      content: { 'application/json': { schema: z.object({ message: z.literal('Hello API') }) } },
    },
  },
});
export const documentationContract = defineRoute({
  method: 'get',
  path: '/openapi.json',
  operationId: 'api_openapi',
  summary: 'OpenAPI document',
  tags: ['api'],
  security: [],
  request: z.object({}),
  responses: {
    200: {
      description: 'OpenAPI 3.1 document assembled without authentication resources.',
      content: {
        'application/json': {
          schema: z.looseObject({
            openapi: z.literal('3.1.0'),
            info: z.object({ title: z.string(), version: z.string() }),
            paths: z.record(z.string(), z.unknown()),
          }),
        },
      },
    },
  },
});

export const authContracts = [
  ...Object.values(passwordContracts),
  ...Object.values(emailContracts),
  ...Object.values(googleContracts),
  ...Object.values(googleAccountContracts),
  ...Object.values(totpContracts),
  ...Object.values(recoveryContracts),
  ...Object.values(changeProofContracts),
  ...Object.values(devicesContracts),
  ...Object.values(methodsContracts),
  ...Object.values(sessionsContracts),
  ...Object.values(passkeysContracts),
  ...Object.values(combinedPasskeyContracts),
  ...Object.values(firstPasskeyContracts),
].map((contract) => ({ ...contract, path: `/auth${contract.path}` }));

export const passkeyRecoveryApiContracts = [
  ...Object.values(passkeyRecoveryContracts),
  replacementContracts.checklist,
  replacementContracts.options,
  replacementContracts.verify,
  replacementContracts.commit,
  replacementContracts.cancel,
].map((contract) => ({ ...contract, path: `/auth${contract.path}` }));

export function createOpenApiDocument(basePath = '/', vault: readonly RouteContract[] = []) {
  return createApiDocument({
    title: 'Nive API',
    version: '0.1.0',
    basePath,
    contracts: apiOperationContracts(vault),
    components: {
      securitySchemes: {
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: '__Host-visomi.sid',
          description:
            'Secure host-only production session. A session may be anonymous, unverified or restricted; documented authorization rules still apply.',
        },
        localSessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'visomi.sid',
          description: 'Loopback HTTP development session.',
        },
        csrf: {
          type: 'apiKey',
          in: 'header',
          name: 'X-CSRF-Token',
          description:
            'Token from GET /auth/session, bound to the browser session. The configured Origin is also required.',
        },
      },
    },
  });
}

export function apiOperationContracts(vault: readonly RouteContract[]) {
  return [
    homeContract,
    documentationContract,
    ...authContracts,
    ...vault,
    ...observabilityContracts,
    runtimeTelemetryContract,
  ];
}
