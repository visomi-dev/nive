import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';

import { httpErrorHandler } from '@visomi-stack/web-backend-shared';
import express, { type Request, type RequestHandler, type Response } from 'express';
import { expect, it, vi } from 'vitest';

import type { AuthRuntime } from '../auth/runtime';

import { createDocumentRouter } from './router';

vi.mock('../db/router', () => ({
  persistenceGuards: (): RequestHandler[] => [(_request, _response, next) => next()],
}));

it('returns a controlled error when document storage is enabled with no bucket', async () => {
  const app = express();
  const request = new IncomingMessage(new Socket());
  const response = new ServerResponse(request);

  request.method = 'GET';
  request.url = '/';
  app.use(createDocumentRouter({} as AuthRuntime, undefined), httpErrorHandler);

  const reply = await new Promise<unknown>((resolve, reject) => {
    vi.spyOn(response, 'end').mockImplementation((body) => {
      resolve(JSON.parse(String(body)));

      return response;
    });

    app(request as Request, response as Response, reject);
  });

  expect(response.statusCode).toBe(503);
  expect(reply).toEqual({ error: 'document_storage_unavailable' });
});
