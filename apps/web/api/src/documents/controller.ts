import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { HttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';

import { requireFull } from '../auth/shared/identity';

import { ciphertextType } from './contract';
import type { DocumentService } from './service';

const actor = (request: Request) => ({ sessionId: request.sessionID, principal: requireFull(request.user) });

export class DocumentController {
  constructor(private readonly documents: DocumentService) {}

  async start(request: Request, response: Response, { body }: { body: { ciphertextBytes: number } }) {
    const reservation = await this.documents.start(actor(request), body.ciphertextBytes);

    return response.status(201).json(reservation);
  }

  async uploadPart(request: Request, response: Response, { params }: { params: { id: string; part: string } }) {
    if (!Buffer.isBuffer(request.body)) {
      throw new HttpError(415, 'document_content_type');
    }

    await this.documents.uploadPart(actor(request), params.id, Number(params.part), Buffer.from(request.body));

    return response.status(204).end();
  }

  async complete(request: Request, response: Response, { params }: { params: { id: string } }) {
    const document = await this.documents.complete(actor(request), params.id);

    return response.json(document);
  }

  async list(request: Request, response: Response, { query }: { query: { after?: string } }) {
    const page = await this.documents.list(actor(request), query.after);

    return response.json(page);
  }

  async download(request: Request, response: Response, { params }: { params: { id: string } }) {
    const document = await this.documents.download(actor(request), params.id);
    const headers = {
      'Content-Type': ciphertextType,
      'Content-Length': String(document.ciphertextBytes),
      'Content-Disposition': 'attachment',
    };

    if (request.method === 'HEAD') {
      response.set(headers).end();

      return;
    }

    const cancelled = new AbortController();
    const abort = () => cancelled.abort();
    const parts = document.open(cancelled.signal);

    response.once('close', abort);

    try {
      // Read the first part before sending headers so an unavailable object can still return a JSON error.
      const first = await parts.next();

      await pipeline(
        Readable.from(
          (async function* () {
            yield first.value;
            yield* parts;
          })(),
          { objectMode: false },
        ),
        response.set(headers),
      );
    } finally {
      response.removeListener('close', abort);

      await parts.return(undefined);
    }
  }

  async delete(request: Request, response: Response, { params }: { params: { id: string } }) {
    const deleted = await this.documents.delete(actor(request), params.id);

    return response.status(deleted ? 204 : 202).end();
  }
}
