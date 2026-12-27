import { HttpError } from '@visomi-stack/web-backend-shared';
import type { Request } from 'express';
import { z } from 'zod';

import { identifierSchema } from '../shared/contracts';

export const changeVerifierSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const proofRef = z.strictObject({ operationId: identifierSchema, verifier: changeVerifierSchema });
export const proofField = { proof: proofRef.optional() };
export const proofBody = z.strictObject(proofField).default({});

export type ChangeProofRef = z.output<typeof proofRef>;
export type ChangeAuthorization = { origin: string; proof?: ChangeProofRef };

export const changeProofRequired = () => new HttpError(400, 'change_proof_required');

export function changeOrigin(request: Request) {
  const origin = request.get('origin')!;

  return new URL(origin).host === request.get('host') ? origin : '';
}

export function changeAuthorization(request: Request, proof?: ChangeProofRef): ChangeAuthorization {
  return { origin: changeOrigin(request), proof };
}
