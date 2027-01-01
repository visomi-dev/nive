import { parseProductPolicy, vaultPolicy, legacyVaultProduct } from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';

import { productPolicyHash } from './policy-hash';

it('fingerprints equivalent parsed manifests consistently and distinguishes other products', () => {
  const { product, ...rest } = vaultPolicy(legacyVaultProduct);
  const reordered = parseProductPolicy({ ...rest, product });
  const other = parseProductPolicy({ ...rest, product: 'synthetic-other' });

  expect(productPolicyHash(reordered)).toBe(productPolicyHash(vaultPolicy(legacyVaultProduct)));
  expect(productPolicyHash(other)).not.toBe(productPolicyHash(vaultPolicy(legacyVaultProduct)));
});
