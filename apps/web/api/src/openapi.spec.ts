import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';

import { createInjector } from '@visomi-stack/backend-shared';
import { featureForOperation, httpErrorHandler, httpOperationFor } from '@visomi-stack/web-backend-shared';
import express, { json, type Request, type RequestHandler, type Response } from 'express';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { type z } from 'zod';

import { createApp } from './app';
import type { devicesContracts, RequestApprovalInput } from './auth/devices/contract';
import { DevicesController } from './auth/devices/controller';
import { createDeviceRouter } from './auth/devices/router';
import { Devices } from './auth/devices/service';
import { emailSchema } from './auth/email/schema';
import { googleContracts } from './auth/google/contract';
import { loginPasswordSchema, newPasswordSchema } from './auth/password/schema';
import { SessionResponses } from './auth/sessions/response';
import { AUTHORIZATION_POLICY, Authorization, denyPermissions } from './auth/shared/authorization';
import { AUTH_CONFIG } from './auth/shared/config';
import { vaultApiContracts } from './db/router';
import { observabilityContracts } from './observability/router';
import { runtimeTelemetryContract } from './observability/runtime-intake';
import { apiOperationContracts, authContracts, type createOpenApiDocument } from './openapi';

function dispatch(app: RequestHandler, path: string, body?: unknown, method = 'GET') {
  const request = new IncomingMessage(new Socket()) as Request;
  const response = new ServerResponse(request);
  const text = body === undefined ? undefined : JSON.stringify(body);

  request.method = method;
  request.url = path;
  Object.assign(request, { sessionID: 'synthetic-browser' });

  if (text !== undefined) {
    request.headers['content-type'] = 'application/json';
    request.headers['content-length'] = String(Buffer.byteLength(text));
  }

  return new Promise<{ status: number; body: ReturnType<typeof createOpenApiDocument> }>((resolve, reject) => {
    vi.spyOn(response, 'end').mockImplementation((chunk?: unknown) => {
      resolve({ status: response.statusCode, body: chunk ? JSON.parse(String(chunk)) : undefined });

      return response;
    });
    app(request, response as Response, reject);

    if (text !== undefined) {
      request.push(text);
    }

    request.push(null);
  });
}

describe('authentication contracts and injectable HTTP controllers', () => {
  it('publishes a complete resource-free OpenAPI document with the standalone or embedded base path', async () => {
    const standalone = await dispatch(createApp(), '/openapi.json');
    const embedded = await dispatch(createApp({ basePath: '/api' }), '/openapi.json');

    expect(standalone.status).toBe(200);
    expect(standalone.body.openapi).toBe('3.1.0');
    expect(standalone.body.servers).toEqual([{ url: '/' }]);
    expect(embedded.body.servers).toEqual([{ url: '/api' }]);
    expect(Object.keys(standalone.body.paths!)).toHaveLength(
      new Set([...authContracts, ...observabilityContracts, runtimeTelemetryContract].map((contract) => contract.path))
        .size + 2,
    );
    expect(standalone.body.paths![runtimeTelemetryContract.path].post).toMatchObject({
      operationId: 'telemetry_runtime',
      security: [],
      requestBody: {
        content: {
          'application/json': {
            schema: { additionalProperties: false, required: ['name', 'outcome', 'durationMs'] },
          },
        },
      },
      responses: { 202: expect.any(Object), 429: expect.any(Object) },
    });
    for (const contract of observabilityContracts) {
      expect(standalone.body.paths![contract.path].get).toMatchObject({
        operationId: contract.operationId,
        security: [{ sessionCookie: [] }, { localSessionCookie: [] }],
        responses: { 403: expect.any(Object) },
      });
    }
    expect(standalone.body.paths!['/admin/observability'].get).toMatchObject({
      description: expect.stringContaining('An operation filter infers its feature'),
    });
    for (const contract of authContracts) {
      const path = contract.path.replaceAll(':id', '{id}');
      const operation = standalone.body.paths![path][contract.method]!;

      expect(operation.operationId).toBe(contract.operationId);
      expect(operation.responses).toEqual(
        expect.objectContaining({ 429: expect.any(Object), 503: expect.any(Object) }),
      );
    }
    expect(standalone.body.paths!['/auth/password/verify'].post!.security).toEqual([
      { sessionCookie: [], csrf: [] },
      { localSessionCookie: [], csrf: [] },
    ]);
    expect(standalone.body.paths!['/auth/sessions/{id}'].delete!.parameters).toEqual([
      expect.objectContaining({ in: 'path', name: 'id', required: true }),
    ]);
    expect(standalone.body.components!.securitySchemes).toEqual(
      expect.objectContaining({
        sessionCookie: expect.objectContaining({ in: 'cookie', name: '__Host-visomi.sid' }),
        csrf: expect.objectContaining({ in: 'header', name: 'X-CSRF-Token' }),
      }),
    );
    expect(JSON.stringify(standalone.body)).not.toContain('SYNTHETIC_PRIVATE');
  });

  it('assigns a unique reviewed operation and feature to every published API contract', () => {
    const operations = apiOperationContracts(vaultApiContracts).map(({ operationId }) => {
      const operation = httpOperationFor(operationId);

      expect(featureForOperation(operation), operationId).toBeDefined();

      return operation;
    });

    expect(new Set(operations).size).toBe(operations.length);
  });

  it('passes normalized, inferred contract output to a class controller before service invocation', async () => {
    expectTypeOf<RequestApprovalInput>().toEqualTypeOf<z.output<typeof devicesContracts.requestApproval.request>>();
    expectTypeOf<RequestApprovalInput>().toEqualTypeOf<Parameters<DevicesController['requestApproval']>[2]>();
    expectTypeOf<Parameters<DevicesController['requestApproval']>[2]['body']['email']>().toEqualTypeOf<string>();
    const request = vi.fn().mockResolvedValue({
      requestId: '11111111-1111-4111-8111-111111111111',
      userCode: '123456',
      expiresAt: new Date(),
    });
    const injector = createInjector([
      DevicesController,
      Authorization,
      { provide: AUTH_CONFIG, useValue: {} },
      { provide: AUTHORIZATION_POLICY, useValue: denyPermissions },
      { provide: Devices, useValue: { request } },
      { provide: SessionResponses, useValue: {} },
    ]);
    const controller = injector.get<DevicesController>(DevicesController);
    const access = injector.get<Authorization>(Authorization);
    const app = express();

    app.use(json());
    app.use(createDeviceRouter(controller, access.authenticated.bind(access)));
    app.use(httpErrorHandler);
    const result = await dispatch(
      app,
      '/device-approval/request',
      { email: '  Synthetic@Example.Test  ', kind: 'local-agent' },
      'POST',
    );

    expect(result.status).toBe(201);
    expect(request).toHaveBeenCalledExactlyOnceWith('synthetic-browser', 'synthetic@example.test', 'local-agent');
    const invalid = await dispatch(
      app,
      '/device-approval/request',
      { email: 'synthetic@example.test', unexpected: true },
      'POST',
    );

    expect(invalid.status).toBe(400);
    expect(request).toHaveBeenCalledOnce();
  });

  it('preserves separate new-password and login rules, NFC Unicode policy and Google intent defaults', () => {
    for (const password of ['short', 'x'.repeat(129)]) {
      expect(newPasswordSchema.safeParse(password).success).toBe(false);
    }
    const normalized = newPasswordSchema.parse('Synthetic e\u0301 password!');

    expect(normalized).toBe('Synthetic é password!');
    expect(newPasswordSchema.safeParse('😀'.repeat(12)).success).toBe(true);
    expect(loginPasswordSchema.safeParse('short').success).toBe(true);
    expect(loginPasswordSchema.safeParse('x'.repeat(513)).success).toBe(false);
    expect(loginPasswordSchema.safeParse('😀'.repeat(257)).success).toBe(false);
    expect(emailSchema.safeParse('invalid').success).toBe(false);
    expect(googleContracts.startGoogle.request.shape.body.parse({})).toEqual({ intent: 'login' });
    expect(googleContracts.startGoogle.request.shape.body.parse({ intent: null })).toEqual({ intent: 'login' });
    expect(googleContracts.startGoogle.request.shape.body.parse({ intent: 'link' })).toEqual({ intent: 'link' });
  });
});
