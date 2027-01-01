import { z } from 'zod';

export const legacyVaultProduct = 'synthetic-example' as const;
export const niveVaultProduct = 'nive' as const;
export const vaultProductSchema = z.enum([legacyVaultProduct, niveVaultProduct]);
export type VaultProduct = z.infer<typeof vaultProductSchema>;

// The original wire format omitted the product. Encrypted contexts still require it explicitly.
export const vaultWireProductSchema = vaultProductSchema.default(legacyVaultProduct);

export function nonLegacyVaultProduct(product: VaultProduct) {
  return product === legacyVaultProduct ? undefined : product;
}

export const vaultProductHeader = 'x-vault-protocol';
export const vaultProductProtocol = 'product-v1';

export function hasVaultProductProtocol(headers: { get: (name: string) => string | null }): boolean {
  return headers.get(vaultProductHeader) === vaultProductProtocol;
}

/** Older servers can deny or omit a newer vault that still exists. */
export function authoritativeVaultDenial(product: VaultProduct, productAware: boolean): boolean {
  return product === legacyVaultProduct || productAware;
}
