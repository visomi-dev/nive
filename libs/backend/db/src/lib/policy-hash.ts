import { createHash } from 'node:crypto';

import type { ProductPolicy } from '@visomi-stack/shared-db';

/** Fingerprint the complete, parsed manifest in its declared schema order. */
export function productPolicyHash(manifest: ProductPolicy): string {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}
