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
