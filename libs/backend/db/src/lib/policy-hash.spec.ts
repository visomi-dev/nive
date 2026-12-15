import { parseProductPolicy, syntheticHybridPolicy } from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';

import { productPolicyHash } from './policy-hash';

it('fingerprints equivalent parsed manifests consistently and distinguishes other products', () => {
  const { product, ...rest } = syntheticHybridPolicy;
  const reordered = parseProductPolicy({ ...rest, product });
  const other = parseProductPolicy({ ...rest, product: 'synthetic-other' });

  expect(productPolicyHash(reordered)).toBe(productPolicyHash(syntheticHybridPolicy));
  expect(productPolicyHash(other)).not.toBe(productPolicyHash(syntheticHybridPolicy));
});
