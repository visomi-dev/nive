import { productPolicyHash } from '@visomi-stack/backend-db';
import {
  legacyVaultProduct,
  vaultPolicy,
  vaultProductHeader,
  vaultProductProtocol,
  vaultProductSchema,
  type VaultProduct,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import type { Request } from 'express';

// Change the default here after the device rollout. Tenant rows determine all subsequent use.
export const newVaultProduct: VaultProduct = legacyVaultProduct;

export const vaultPolicies = vaultProductSchema.options.map((product) => ({
  product,
  hash: productPolicyHash(vaultPolicy(product)),
}));

export function productAware(request: Request): boolean {
  return request.get(vaultProductHeader) === vaultProductProtocol;
}

export function requireProductAware(product: string, aware: boolean | undefined, browser = false): void {
  if (product !== legacyVaultProduct && aware === false) {
    refuseProductMismatch(browser);
  }
}

export function refuseProductMismatch(browser: boolean): never {
  // Released clients retain a queued batch on 425 and already display these update codes.
  throw new HttpError(425, browser ? 'unsupported-version' : 'sync_protocol_unsupported');
}
