import { documentSchema } from '@visomi-stack/backend-db';
import type { PrivateObjects } from '@visomi-stack/backend-shared';
import { HttpError, routes } from '@visomi-stack/web-backend-shared';
import { Router, json, raw, type ErrorRequestHandler } from 'express';

import type { AuthRuntime } from '../auth/runtime';
import { persistenceGuards } from '../db/router';

import { ciphertextType, documentContracts as contracts } from './contract';
import { DocumentController } from './controller';
import { DocumentService } from './service';

const documentErrors: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.destroyed) {
    return;
  }

  switch ((error as { type?: string }).type) {
    case 'entity.too.large':
      return next(new HttpError(413, 'document_size_invalid'));
    case 'entity.parse.failed':
      return next(new HttpError(400, 'request_invalid'));
    case 'encoding.unsupported':
      return next(new HttpError(415, 'document_content_type'));
    default:
      return next(HttpError.is(error) ? error : new HttpError(503, 'document_storage_unavailable'));
  }
};

export function createDocumentRouter(auth: AuthRuntime, objects: PrivateObjects | undefined) {
  const router = Router();

  router.use(...persistenceGuards(auth, 'documents'));

  if (!objects) {
    router.use(() => {
      throw new HttpError(503, 'document_storage_unavailable');
    });

    return router;
  }

  const controller = new DocumentController(new DocumentService(auth.database, objects));

  routes.register(
    router,
    [
      {
        contract: contracts.start,
        beforeValidation: [json({ limit: '1kb', inflate: false })],
        handler: controller.start,
      },
      {
        contract: contracts.uploadPart,
        beforeValidation: [
          raw({ type: ciphertextType, limit: documentSchema.documentLimits.partBytes, inflate: false }),
        ],
        handler: controller.uploadPart,
      },
      { contract: contracts.complete, handler: controller.complete },
      { contract: contracts.list, handler: controller.list },
      { contract: contracts.download, handler: controller.download },
      { contract: contracts.delete, handler: controller.delete },
    ],
    controller,
  );
  router.use(documentErrors);

  return router;
}
