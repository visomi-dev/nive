import { documentSchema } from '@visomi-stack/backend-db';
import { defineRoute } from '@visomi-stack/web-backend-shared';
import { z } from 'zod';

import {
  commonErrors,
  cookieSecurity,
  csrfSecurity,
  identityParams,
  mutationDescription,
} from '../auth/shared/contracts';

export const documentsPath = '/documents';
export const ciphertextType = 'application/octet-stream';
const { fileBytes, partBytes } = documentSchema.documentLimits;
const document = z.object({ id: z.uuid(), ciphertextBytes: z.number().int(), createdAt: z.iso.datetime() });
const mutation = { tags: ['documents'], security: csrfSecurity, description: mutationDescription };
const read = { tags: ['documents'], security: cookieSecurity };
const bytes = z.string().meta({ format: 'binary' });
const jsonResponse = (description: string, schema: z.ZodType) => ({
  description,
  content: { 'application/json': { schema } },
});
const noContent = { description: 'Request completed.' };

export const documentContracts = {
  start: defineRoute({
    ...mutation,
    method: 'post',
    path: '/',
    operationId: 'documents_start',
    summary: 'Reserve storage for ciphertext',
    request: z.object({ body: z.strictObject({ ciphertextBytes: z.int().positive() }) }),
    responses: {
      ...commonErrors,
      409: { ...commonErrors[409], description: 'The account has insufficient document storage.' },
      201: jsonResponse(
        'Upload reservation.',
        z.object({ id: z.uuid(), expiresAt: z.iso.datetime(), partBytes: z.number().int() }),
      ),
      413: {
        ...commonErrors[413],
        description: `Ciphertext exceeds ${fileBytes} bytes or the JSON body exceeds 1 KiB.`,
      },
    },
  }),
  uploadPart: defineRoute({
    ...mutation,
    method: 'put',
    path: '/:id/parts/:part',
    operationId: 'documents_uploadPart',
    summary: 'Upload one numbered ciphertext part',
    request: z.object({ params: identityParams.extend({ part: z.string().regex(/^[1-9][0-9]?$/) }) }),
    requestBody: { required: true, content: { [ciphertextType]: { schema: bytes } } },
    responses: {
      ...commonErrors,
      204: noContent,
      409: { ...commonErrors[409], description: 'The part is out of order or differs from the stored part.' },
      413: { ...commonErrors[413], description: `Part exceeds ${partBytes} bytes.` },
      415: { description: 'Expected uncompressed application/octet-stream.' },
    },
  }),
  complete: defineRoute({
    ...mutation,
    method: 'post',
    path: '/:id/complete',
    operationId: 'documents_complete',
    summary: 'Publish a complete ciphertext upload',
    request: z.object({ params: identityParams }),
    responses: {
      ...commonErrors,
      200: jsonResponse('Stored document.', document),
      409: { ...commonErrors[409], description: 'The upload still has missing parts.' },
    },
  }),
  list: defineRoute({
    ...read,
    method: 'get',
    path: '/',
    operationId: 'documents_list',
    summary: 'List completed documents',
    request: z.object({ query: z.strictObject({ after: z.uuid().optional() }) }),
    responses: {
      ...commonErrors,
      200: jsonResponse('Document page.', z.object({ items: z.array(document), next: z.uuid().nullable() })),
    },
  }),
  download: defineRoute({
    ...read,
    method: 'get',
    path: '/:id',
    operationId: 'documents_download',
    summary: 'Download stored ciphertext',
    request: z.object({ params: identityParams }),
    responses: {
      ...commonErrors,
      200: { description: 'Ciphertext.', content: { [ciphertextType]: { schema: bytes } } },
    },
  }),
  delete: defineRoute({
    ...mutation,
    method: 'delete',
    path: '/:id',
    operationId: 'documents_delete',
    summary: 'Delete a document and its job references',
    request: z.object({ params: identityParams }),
    responses: {
      ...commonErrors,
      202: { description: 'Document access removed and bucket cleanup queued.' },
      204: noContent,
    },
  }),
};

export const documentApiContracts = Object.values(documentContracts).map((contract) => ({
  ...contract,
  path: contract.path === '/' ? documentsPath : `${documentsPath}${contract.path}`,
}));
